//! The `fuser::Filesystem` implementation.
//!
//! Callbacks are synchronous (libfuse contract); each one bridges into the
//! async IPC client via a borrowed `tokio::runtime::Handle::block_on`.
//!
//! State lives in `AgentFsFs` and is concurrency-safe (the helper opens at
//! least one tokio worker thread).
//!
//! v1 scope (matches plan §Phase 2 op set):
//!
//! - Read side: lookup, getattr, readdir, open, read, release, readlink.
//! - Write side: create, write, flush, release (close-time PUT), truncate,
//!   unlink, rename, mkdir, rmdir.
//! - No-op: chmod, chown, utimens, fsync, fsyncdir, setxattr, getxattr,
//!   listxattr, removexattr, access.
//! - ENOSYS: flock, setlk/getlk, bmap, copy_file_range, ioctl, fallocate,
//!   poll.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use tokio::runtime::Handle;
use tokio::sync::Mutex as AsyncMutex;

use crate::ipc::{AttrInfo, IpcTrait, NodeKind, Request, Response};
use crate::layout::{
    current_symlink_target, root_readdir_entries, FsNode, InodeAllocator, TtlCache, ROOT_INODE,
};

/// readdir cache key: `(drive, dir_path)` → list of `(name, kind, inode)`.
type ReaddirCache = TtlCache<(String, String), Vec<(String, NodeKind, u64)>>;

/// Per-open working-copy bookkeeping. Each `open()` creates one of these.
#[derive(Debug, Clone)]
pub struct OpenFile {
    pub fh: u64,
    pub tmp_path: PathBuf,
    pub base_version: Option<u64>,
    pub base_hash: String,
    pub dirty: bool,
    pub drive: String,
    pub path: String,
    /// The process that opened the file.
    pub opener: Option<u32>,
    /// The error of the last `close`, while the bytes are still the same.
    pub failed: Option<i32>,
    /// `path` was removed or renamed while this file was open. Close still
    /// uploads there, but the name is free for other files.
    pub detached: bool,
}

impl OpenFile {
    fn is_at(&self, drive: &str, path: &str) -> bool {
        !self.detached && self.drive == drive && self.path == path
    }
}

/// FUSE filesystem state.
///
/// Generic over the IPC backend so unit tests can swap in `MockIpc`.
pub struct AgentFsFs<I: IpcTrait + ?Sized> {
    pub handle: Handle,
    pub ipc: Arc<I>,
    pub mount_workdir: PathBuf,
    pub pid: u32,

    pub inodes: AsyncMutex<HashMap<u64, FsNode>>,
    pub open_files: AsyncMutex<HashMap<u64, OpenFile>>,
    /// Reverse map: `(drive, path)` → inode. Lets us recycle inodes across
    /// lookups so the kernel's `nlookup`/cache references stay consistent.
    pub path_to_inode: AsyncMutex<HashMap<(String, String), u64>>,
    pub next_inode: InodeAllocator,
    pub next_fh: AtomicU64,
    pub readdir_cache: ReaddirCache,
    pub getattr_cache: TtlCache<u64, AttrInfo>,
    /// Uid/gid for synthetic stat replies (the kernel cares about these for
    /// `default_permissions`).
    pub uid: u32,
    pub gid: u32,
}

impl<I: IpcTrait + ?Sized> AgentFsFs<I> {
    pub fn new(handle: Handle, ipc: Arc<I>, mount_workdir: PathBuf, pid: u32) -> Self {
        let mut inodes = HashMap::new();
        inodes.insert(ROOT_INODE, FsNode::root());
        // SAFETY: getuid/getgid are infallible.
        let uid = unsafe { libc::getuid() };
        let gid = unsafe { libc::getgid() };
        Self {
            handle,
            ipc,
            mount_workdir,
            pid,
            inodes: AsyncMutex::new(inodes),
            open_files: AsyncMutex::new(HashMap::new()),
            path_to_inode: AsyncMutex::new(HashMap::new()),
            next_inode: InodeAllocator::new(),
            next_fh: AtomicU64::new(1),
            readdir_cache: TtlCache::new(Duration::from_secs(15)),
            getattr_cache: TtlCache::new(Duration::from_secs(5)),
            uid,
            gid,
        }
    }

    /// Lookup an inode by number. Returns `None` if we never minted it.
    pub async fn get_inode(&self, ino: u64) -> Option<FsNode> {
        self.inodes.lock().await.get(&ino).cloned()
    }

    /// Mint a fresh inode for `(drive, path)` and store it.
    pub async fn insert_inode(&self, node: FsNode) -> u64 {
        let key = (node.drive.clone(), node.path.clone());
        let mut p2i = self.path_to_inode.lock().await;
        if let Some(&existing) = p2i.get(&key) {
            // Refresh the cached attrs while preserving the inode number.
            let mut map = self.inodes.lock().await;
            let mut n = node;
            n.inode = existing;
            map.insert(existing, n);
            return existing;
        }
        let mut map = self.inodes.lock().await;
        let ino = if node.inode == 0 {
            self.next_inode.next()
        } else {
            node.inode
        };
        let mut n = node;
        n.inode = ino;
        map.insert(ino, n);
        p2i.insert(key, ino);
        ino
    }

    // -----------------------------------------------------------------------
    // Working-copy lifecycle
    // -----------------------------------------------------------------------

    /// `open(path)` flow: GET bytes from daemon over IPC, write to a local
    /// working copy, register an `OpenFile`. Returns the file handle.
    pub async fn open_for_read(&self, drive: &str, path: &str) -> std::result::Result<u64, i32> {
        // A file that was created here and is still open may not be on the
        // server yet. Ask with `GetAttr`: the daemon has no 404 for `OpenRead`.
        if let Some(copy) = self.never_saved(drive, path).await {
            if let Err(libc::ENOENT) = self.stored_attr(drive, path).await {
                let bytes = std::fs::read(copy).map_err(|_| libc::EIO)?;
                let fh = self.create_local(drive, path).await?;
                let mut files = self.open_files.lock().await;
                let of = files.get_mut(&fh).ok_or(libc::EBADF)?;
                // Nothing to save until this handle writes.
                of.dirty = false;
                write_perm_0600(&of.tmp_path, &bytes).map_err(|_| libc::EIO)?;
                return Ok(fh);
            }
        }
        let req = Request::OpenRead {
            drive: drive.to_string(),
            path: path.to_string(),
        };
        let resp = self.ipc.send(req).await.map_err(|_| libc::EIO)?;
        let (bytes, version, content_hash) = match resp {
            Response::OpenRead {
                bytes,
                version,
                content_hash,
                ..
            } => (bytes, version, content_hash),
            Response::Error {
                http_status, code, ..
            } => {
                let c = code.as_deref().map(crate::errno::ErrorCode::parse_code);
                return Err(crate::errno::map(http_status, c));
            }
            _ => return Err(libc::EIO),
        };

        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self.mount_workdir.join(fh.to_string());
        std::fs::create_dir_all(&self.mount_workdir).map_err(|_| libc::EIO)?;
        write_perm_0600(&tmp_path, &bytes).map_err(|_| libc::EIO)?;

        let open = OpenFile {
            fh,
            tmp_path,
            base_version: Some(version),
            base_hash: content_hash,
            dirty: false,
            drive: drive.to_string(),
            path: path.to_string(),
            detached: false,
            opener: None,
            failed: None,
        };
        self.open_files.lock().await.insert(fh, open);
        Ok(fh)
    }

    /// Open a file for new content: an empty working copy. The old
    /// bytes are not needed, only the version that this write replaces.
    async fn open_truncated(&self, drive: &str, path: &str) -> std::result::Result<u64, i32> {
        let (version, hash) = match self.stored_attr(drive, path).await {
            Ok(a) => (a.version, a.content_hash),
            Err(libc::ENOENT) if self.never_saved(drive, path).await.is_some() => {
                return self.create_local(drive, path).await;
            }
            Err(e) => return Err(e),
        };
        let fh = self.create_local(drive, path).await?;
        if let Some(of) = self.open_files.lock().await.get_mut(&fh) {
            of.base_version = version;
            // The hash of the old bytes: the same bytes again are not uploaded. If it
            // is not known, no hash is equal to this one, and everything is.
            of.base_hash = hash.unwrap_or_default();
        }
        Ok(fh)
    }

    /// `open(path, O_TRUNC)`. Another open copy of the file shrinks as well.
    pub async fn open_and_truncate(
        &self,
        drive: &str,
        path: &str,
    ) -> std::result::Result<u64, i32> {
        let fh = self.open_truncated(drive, path).await?;
        let shared = {
            let files = self.open_files.lock().await;
            let copies = files.values().filter(|f| f.is_at(drive, path));
            copies.count() > 1
        };
        if shared {
            if let Err(e) = self.truncate_path(drive, path, 0).await {
                // The kernel sends no release for an open that failed.
                self.discard(fh).await;
                return Err(e);
            }
        }
        Ok(fh)
    }

    /// Drop a working copy that nobody will close.
    async fn discard(&self, fh: u64) {
        if let Some(of) = self.open_files.lock().await.remove(&fh) {
            let _ = std::fs::remove_file(of.tmp_path);
        }
    }

    /// Truncate a path, not a handle: save the new length now, and give it to
    /// every working copy that is open. A copy that keeps the old length would
    /// put the old tail back when it closes.
    pub async fn truncate_path(
        &self,
        drive: &str,
        path: &str,
        size: u64,
    ) -> std::result::Result<(), i32> {
        let is_copy = |f: &OpenFile| f.is_at(drive, path);
        let new_here = self.never_saved(drive, path).await.is_some();
        // A file that was created here and is still open has no stored bytes.
        let mut saved = None;
        if !new_here {
            let fh = if size == 0 {
                self.open_truncated(drive, path).await?
            } else {
                self.open_for_read(drive, path).await?
            };
            if let Err(e) = self.truncate_local(fh, size).await {
                self.discard(fh).await;
                return Err(e);
            }
            let old = self.open_files.lock().await[&fh].base_version;
            let done = self.save(fh, true).await;
            self.discard(fh).await;
            saved = done?.map(|new| (old, new));
        }
        for f in self.open_files.lock().await.values_mut() {
            if !is_copy(f) {
                continue;
            }
            set_len(&f.tmp_path, size)?;
            f.failed = None;
            // Only a copy of the version that this replaced moves on to the new
            // one. Any other copy still has to end as a conflict.
            if let Some((old, (version, hash))) = &saved {
                if f.base_version == *old {
                    f.base_version = Some(*version);
                    f.base_hash = hash.clone();
                }
            }
        }
        Ok(())
    }

    /// `create(path)` flow: register an `OpenFile` with no remote bytes yet.
    /// On close we'll PUT the local body with `base_version = None`.
    pub async fn create_local(&self, drive: &str, path: &str) -> std::result::Result<u64, i32> {
        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self.mount_workdir.join(fh.to_string());
        std::fs::create_dir_all(&self.mount_workdir).map_err(|_| libc::EIO)?;
        write_perm_0600(&tmp_path, &[]).map_err(|_| libc::EIO)?;
        let open = OpenFile {
            fh,
            tmp_path,
            base_version: None,
            base_hash: sha256_hex(&[]),
            dirty: true,
            drive: drive.to_string(),
            path: path.to_string(),
            detached: false,
            opener: None,
            failed: None,
        };
        self.open_files.lock().await.insert(fh, open);
        Ok(fh)
    }

    /// `read(fh, offset, size)` — serve from the working copy.
    pub async fn read_local(
        &self,
        fh: u64,
        offset: u64,
        size: u32,
    ) -> std::result::Result<Vec<u8>, i32> {
        let path = {
            let map = self.open_files.lock().await;
            let of = map.get(&fh).ok_or(libc::EBADF)?;
            of.tmp_path.clone()
        };
        let mut f = std::fs::File::open(&path).map_err(|_| libc::EIO)?;
        f.seek(SeekFrom::Start(offset)).map_err(|_| libc::EIO)?;
        let mut buf = vec![0u8; size as usize];
        let n = f.read(&mut buf).map_err(|_| libc::EIO)?;
        buf.truncate(n);
        Ok(buf)
    }

    /// `write(fh, offset, data)` — append to / overwrite the working copy.
    pub async fn write_local(
        &self,
        fh: u64,
        offset: u64,
        data: &[u8],
    ) -> std::result::Result<u32, i32> {
        let path = {
            let mut map = self.open_files.lock().await;
            let of = map.get_mut(&fh).ok_or(libc::EBADF)?;
            of.dirty = true;
            of.failed = None;
            of.tmp_path.clone()
        };
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .map_err(|_| libc::EIO)?;
        f.seek(SeekFrom::Start(offset)).map_err(|_| libc::EIO)?;
        f.write_all(data).map_err(|_| libc::EIO)?;
        Ok(data.len() as u32)
    }

    /// A write with `O_APPEND` goes to the end of the working copy. The kernel's
    /// offset is the size that it knows, which can be another version's.
    pub async fn append_local(&self, fh: u64, data: &[u8]) -> std::result::Result<u32, i32> {
        let end = self.copy_len(fh).await.ok_or(libc::EBADF)?;
        self.write_local(fh, end, data).await
    }

    async fn copy_len(&self, fh: u64) -> Option<u64> {
        let files = self.open_files.lock().await;
        let meta = std::fs::metadata(&files.get(&fh)?.tmp_path).ok()?;
        Some(meta.len())
    }

    /// Size and mtime of the copy behind `fh`, when its file was removed or
    /// renamed: there is no path left to ask the server about.
    async fn detached_copy(&self, fh: u64) -> Option<(u64, i64)> {
        let files = self.open_files.lock().await;
        let copy = files.get(&fh).filter(|f| f.detached)?;
        let meta = std::fs::metadata(&copy.tmp_path).ok()?;
        let mtime = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
        Some((meta.len(), mtime.as_secs() as i64))
    }

    /// Size and mtime of a file with bytes that the server does not have yet.
    /// The kernel takes its file size from our answers. With the server's size
    /// it would cut a read, and put the next append on top of the unsaved bytes.
    async fn unsaved(&self, drive: &str, path: &str) -> Option<AttrInfo> {
        let files = self.open_files.lock().await;
        let copy = files
            .values()
            .filter(|f| f.dirty && f.is_at(drive, path))
            .max_by_key(|f| f.fh)?;
        let meta = std::fs::metadata(&copy.tmp_path).ok()?;
        let mtime = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
        Some(AttrInfo {
            kind: NodeKind::File,
            size: meta.len(),
            mtime_unix: mtime.as_secs() as i64,
            version: copy.base_version,
            content_hash: None,
        })
    }

    /// The newest working copy of a file that was created here and not saved.
    async fn never_saved(&self, drive: &str, path: &str) -> Option<PathBuf> {
        let files = self.open_files.lock().await;
        files
            .values()
            .filter(|f| f.dirty && f.base_version.is_none() && f.is_at(drive, path))
            .max_by_key(|f| f.fh)
            .map(|f| f.tmp_path.clone())
    }

    /// `path` no longer names the open copies of it, or of anything below it.
    async fn detach(&self, drive: &str, path: &str) {
        let below = format!("{path}/");
        for f in self.open_files.lock().await.values_mut() {
            if f.drive == drive && (f.path == path || f.path.starts_with(&below)) {
                f.detached = true;
            }
        }
    }

    /// Attributes of a path below a drive root. Unsaved bytes answer, unless the
    /// stored file that they belong to is gone: another client removed or renamed it.
    async fn attr(&self, drive: &str, path: &str) -> std::result::Result<AttrInfo, i32> {
        // The copy first: a new file that is saved while we ask is not "gone".
        let Some(unsaved) = self.unsaved(drive, path).await else {
            return self.stored_attr(drive, path).await;
        };
        match self.stored_attr(drive, path).await {
            Err(libc::ENOENT) if unsaved.version.is_some() => {
                self.detach(drive, path).await;
                Err(libc::ENOENT)
            }
            _ => Ok(unsaved),
        }
    }

    /// Attributes of a path as the server has it.
    async fn stored_attr(&self, drive: &str, path: &str) -> std::result::Result<AttrInfo, i32> {
        let req = Request::GetAttr {
            drive: drive.to_string(),
            path: path.to_string(),
        };
        match self.ipc.send(req).await.map_err(|_| libc::EIO)? {
            Response::Attr(a) => Ok(a),
            Response::Error {
                http_status, code, ..
            } => {
                let c = code.as_deref().map(crate::errno::ErrorCode::parse_code);
                Err(crate::errno::map(http_status, c))
            }
            _ => Err(libc::EIO),
        }
    }

    /// `truncate(fh, size)` — local ftruncate.
    pub async fn truncate_local(&self, fh: u64, size: u64) -> std::result::Result<(), i32> {
        let path = {
            let mut map = self.open_files.lock().await;
            let of = map.get_mut(&fh).ok_or(libc::EBADF)?;
            of.dirty = true;
            of.failed = None;
            of.tmp_path.clone()
        };
        set_len(&path, size)
    }

    pub async fn set_opener(&self, fh: u64, opener: Option<u32>) {
        if let Some(of) = self.open_files.lock().await.get_mut(&fh) {
            of.opener = opener;
        }
    }

    /// `flush(fh)`: one per `close()` of a descriptor, and `close()` returns its
    /// error. Only the process that opened the file saves here: each child that
    /// inherits a log file closes it too, and would add a version per child.
    /// And only its last descriptor counts: a shell script that logs here moves
    /// and closes a copy of the descriptor for each `echo x >&2`.
    pub async fn flush_close(&self, fh: u64, caller: Option<u32>) -> std::result::Result<(), i32> {
        let (opener, file) = {
            let files = self.open_files.lock().await;
            let of = files.get(&fh).ok_or(libc::EBADF)?;
            if !of.dirty {
                return Ok(());
            }
            (of.opener, format!("{}{}", of.drive, of.path))
        };
        match caller {
            Some(pid) if caller == opener && !writes_to(pid, &file) => {
                let saved = self.save(fh, false).await;
                if let Some(of) = self.open_files.lock().await.get_mut(&fh) {
                    of.failed = saved.as_ref().err().copied();
                }
                saved.map(drop)
            }
            _ => Ok(()),
        }
    }

    /// `release(fh)`: the last descriptor is gone. Saves what no `flush` saved.
    /// The kernel drops an error from here, so bytes that cannot be saved stay
    /// on this machine.
    ///
    /// Returns `Ok(None)` if there was nothing to save (clean or hash-dedup),
    /// `Ok(Some((version, hash)))` if a PUT happened, or `Err(errno)`.
    pub async fn release_close(&self, fh: u64) -> std::result::Result<Option<(u64, String)>, i32> {
        // `close` reported this error already: the same bytes are not sent again.
        let failed = self.open_files.lock().await.get(&fh).and_then(|f| f.failed);
        let saved = match failed {
            Some(errno) => Err(errno),
            None => self.save(fh, true).await,
        };
        let open = self.open_files.lock().await.remove(&fh);
        if let Some(open) = open {
            match saved {
                Ok(_) => drop(std::fs::remove_file(&open.tmp_path)),
                Err(errno) => self.keep_unsaved(&open, errno),
            }
        }
        saved
    }

    /// Move a working copy that could not be saved to `${home}/unsaved/`.
    fn keep_unsaved(&self, open: &OpenFile, errno: i32) {
        // The working copies are in `${home}/mount/<pid>/`.
        let home = self.mount_workdir.ancestors().nth(2);
        let dir = home.unwrap_or(&self.mount_workdir).join("unsaved");
        let mut name = open.path.rsplit('/').next().unwrap_or_default();
        // Leave room for the prefix: a file name has at most 255 bytes.
        while name.len() > 200 {
            name = &name[name.chars().next().map_or(1, char::len_utf8)..];
        }
        let kept = dir.join(format!("{}-{}-{name}", now_unix(), open.fh));
        let moved =
            std::fs::create_dir_all(&dir).and_then(|()| std::fs::rename(&open.tmp_path, &kept));
        let (drive, path) = (&open.drive, &open.path);
        tracing::error!(drive, path, errno, kept = %kept.display(), ?moved, "save failed");
    }

    /// PUT the working copy if it has new bytes, with hash-dedup and conflict
    /// surfacing. The handle stays usable. Only `last` saves an empty file: for
    /// `> f` a shell closes its first descriptor before anything is written.
    async fn save(&self, fh: u64, last: bool) -> std::result::Result<Option<(u64, String)>, i32> {
        let open = {
            let files = self.open_files.lock().await;
            files.get(&fh).ok_or(libc::EBADF)?.clone()
        };
        if !open.dirty {
            return Ok(None);
        }

        let bytes = std::fs::read(&open.tmp_path).map_err(|_| libc::EIO)?;
        if bytes.is_empty() && !last {
            return Ok(None);
        }
        let hash = sha256_hex(&bytes);
        let is_new = open.base_version.is_none();
        if hash == open.base_hash && !is_new {
            // Dedup short-circuit.
            return Ok(None);
        }

        let req = Request::OpenWrite {
            drive: open.drive.clone(),
            path: open.path.clone(),
            base_version: open.base_version,
            content_hash: hash.clone(),
            bytes: bytes.clone(),
        };
        match self.ipc.send(req).await.map_err(|_| libc::EIO)? {
            Response::OpenWrite {
                version,
                content_hash,
                ..
            } => {
                // Bust readdir cache for the parent dir.
                self.readdir_cache
                    .invalidate(&(open.drive.clone(), parent_dir(&open.path).to_string()));
                self.getattr_cache.clear();
                if let Some(of) = self.open_files.lock().await.get_mut(&fh) {
                    of.base_version = Some(version);
                    of.base_hash = hash;
                    of.dirty = false;
                }
                Ok(Some((version, content_hash)))
            }
            Response::Error {
                http_status, code, ..
            } => {
                let c = code.as_deref().map(crate::errno::ErrorCode::parse_code);
                let errno = crate::errno::map(http_status, c);
                // For conflicts, fire-and-forget RecordConflict via IPC. The
                // daemon owns the actual NDJSON writer in v1.
                if matches!(c, Some(crate::errno::ErrorCode::EditConflict)) {
                    let rec = Request::RecordConflict {
                        drive: open.drive.clone(),
                        path: open.path.clone(),
                        base_version: open.base_version.unwrap_or(0),
                        head_version: 0,
                        base_hash: open.base_hash.clone(),
                        attempted_hash: hash.clone(),
                        bytes: bytes.len() as u64,
                    };
                    let _ = self.ipc.send(rec).await;
                }
                Err(errno)
            }
            _ => Err(libc::EIO),
        }
    }

    // -----------------------------------------------------------------------
    // Helpers used by the fuser::Filesystem trait callbacks
    // -----------------------------------------------------------------------

    /// Resolve `(parent_ino, name)` → child `FsNode`, fetching via IPC if
    /// the inode hasn't been seen before. Used by `lookup` and `unlink` /
    /// `rmdir` / `rename`.
    pub async fn resolve_child(
        &self,
        parent_ino: u64,
        name: &str,
    ) -> std::result::Result<FsNode, i32> {
        let parent = self.get_inode(parent_ino).await.ok_or(libc::ENOENT)?;

        // Root-level lookups are virtual: each entry is either a drive
        // (Dir) or the `current` symlink.
        if parent_ino == ROOT_INODE {
            if name == "current" {
                let node = FsNode {
                    inode: 0,
                    kind: NodeKind::Symlink,
                    drive: String::new(),
                    path: "/current".into(),
                    head_version: None,
                    content_hash: None,
                    size: 0,
                    mtime_unix: 0,
                };
                let ino = self.insert_inode(node.clone()).await;
                return Ok(FsNode { inode: ino, ..node });
            }
            // Otherwise it must be a drive slug — confirm via ListDrives.
            let drives = self.list_drives_cached().await?;
            for d in &drives {
                if d.slug == name {
                    let node = FsNode {
                        inode: 0,
                        kind: NodeKind::Dir,
                        drive: d.slug.clone(),
                        path: "/".into(),
                        head_version: None,
                        content_hash: None,
                        size: 0,
                        mtime_unix: 0,
                    };
                    let ino = self.insert_inode(node.clone()).await;
                    return Ok(FsNode { inode: ino, ..node });
                }
            }
            return Err(libc::ENOENT);
        }

        // Below the root we live inside a drive — join the parent's path
        // and ask the daemon for the child's attrs.
        let child_path = join_path(&parent.path, name);
        let attr = self.attr(&parent.drive, &child_path).await?;

        let node = FsNode {
            inode: 0,
            kind: attr.kind,
            drive: parent.drive.clone(),
            path: child_path,
            head_version: attr.version,
            content_hash: attr.content_hash.clone(),
            size: attr.size,
            mtime_unix: attr.mtime_unix,
        };
        let ino = self.insert_inode(node.clone()).await;
        Ok(FsNode { inode: ino, ..node })
    }

    /// Walk the root + drive layout to produce `(ino, name, kind)` entries
    /// for a `readdir`.
    pub async fn readdir_entries(
        &self,
        ino: u64,
    ) -> std::result::Result<Vec<(u64, String, NodeKind)>, i32> {
        let node = self.get_inode(ino).await.ok_or(libc::ENOENT)?;
        if ino == ROOT_INODE {
            let drives = self.list_drives_cached().await?;
            let entries = root_readdir_entries(&drives);
            let mut out = Vec::with_capacity(entries.len());
            for (name, kind) in entries {
                let path = if kind == NodeKind::Symlink {
                    "/current".to_string()
                } else {
                    "/".to_string()
                };
                let child = FsNode {
                    inode: 0,
                    kind,
                    drive: if kind == NodeKind::Symlink {
                        String::new()
                    } else {
                        name.clone()
                    },
                    path,
                    head_version: None,
                    content_hash: None,
                    size: 0,
                    mtime_unix: 0,
                };
                let cino = self.insert_inode(child).await;
                out.push((cino, name, kind));
            }
            return Ok(out);
        }

        // Cache lookup for non-root readdirs.
        let cache_key = (node.drive.clone(), node.path.clone());
        if let Some(cached) = self.readdir_cache.get(&cache_key) {
            return Ok(cached.into_iter().map(|(n, k, i)| (i, n, k)).collect());
        }
        let req = Request::ReadDir {
            drive: node.drive.clone(),
            path: node.path.clone(),
        };
        let entries = match self.ipc.send(req).await.map_err(|_| libc::EIO)? {
            Response::DirEntries(v) => v,
            Response::Error {
                http_status, code, ..
            } => {
                let c = code.as_deref().map(crate::errno::ErrorCode::parse_code);
                return Err(crate::errno::map(http_status, c));
            }
            _ => return Err(libc::EIO),
        };

        let mut out = Vec::with_capacity(entries.len());
        let mut cache_val = Vec::with_capacity(entries.len());
        for e in entries {
            let child_path = join_path(&node.path, &e.name);
            let child = FsNode {
                inode: 0,
                kind: e.kind,
                drive: node.drive.clone(),
                path: child_path,
                head_version: e.version,
                content_hash: e.content_hash.clone(),
                size: e.size,
                mtime_unix: e.mtime_unix,
            };
            let cino = self.insert_inode(child).await;
            out.push((cino, e.name.clone(), e.kind));
            cache_val.push((e.name, e.kind, cino));
        }
        self.readdir_cache.insert(cache_key, cache_val);
        Ok(out)
    }

    async fn list_drives_cached(&self) -> std::result::Result<Vec<crate::ipc::DriveInfo>, i32> {
        let req = Request::ListDrives;
        match self.ipc.send(req).await.map_err(|_| libc::EIO)? {
            Response::Drives(v) => Ok(v),
            Response::Error {
                http_status, code, ..
            } => {
                let c = code.as_deref().map(crate::errno::ErrorCode::parse_code);
                Err(crate::errno::map(http_status, c))
            }
            _ => Err(libc::EIO),
        }
    }

    /// Stat a node by inode: its attributes, its mode, and how long the kernel
    /// may keep them. Unsaved bytes count. With a handle, the size is that of
    /// its own working copy.
    pub async fn stat_inode(
        &self,
        ino: u64,
        fh: Option<u64>,
    ) -> std::result::Result<(NodeKind, u64, i64, u32, Duration), i32> {
        if let Some(fh) = fh {
            if let Some((size, mtime)) = self.detached_copy(fh).await {
                // Cached, because `fstat` comes without a handle and has no path to ask about.
                return Ok((NodeKind::File, size, mtime, 0o644, TTL));
            }
        }
        let node = self.get_inode(ino).await.ok_or(libc::ENOENT)?;

        // Root + drive roots are virtual directories — no IPC needed.
        if ino == ROOT_INODE || node.path == "/" {
            return Ok((NodeKind::Dir, 0, 0, 0o755, TTL));
        }
        if matches!(node.kind, NodeKind::Symlink) {
            // Just the synthetic "current" symlink for now.
            return Ok((NodeKind::Symlink, 0, 0, 0o777, TTL));
        }
        // Re-fetch attrs to keep size + mtime fresh.
        let a = self.attr(&node.drive, &node.path).await?;
        let mode = match a.kind {
            NodeKind::Dir => 0o755,
            NodeKind::File => 0o644,
            NodeKind::Symlink => 0o777,
        };
        let size = match fh {
            Some(fh) => self.copy_len(fh).await.unwrap_or(a.size),
            None => a.size,
        };
        // The kernel keeps one size per file, not per handle. A size that only
        // this handle has must not answer the next stat by path.
        let ttl = if size == a.size { TTL } else { Duration::ZERO };
        Ok((a.kind, size, a.mtime_unix, mode, ttl))
    }

    pub async fn unlink_path(&self, parent_ino: u64, name: &str) -> std::result::Result<(), i32> {
        let parent = self.get_inode(parent_ino).await.ok_or(libc::ENOENT)?;
        if parent_ino == ROOT_INODE {
            return Err(libc::EROFS);
        }
        let path = join_path(&parent.path, name);
        let req = Request::Unlink {
            drive: parent.drive.clone(),
            path: path.clone(),
        };
        match self.ipc.send(req).await.map_err(|_| libc::EIO)? {
            Response::Ok => {
                self.detach(&parent.drive, &path).await;
                self.readdir_cache
                    .invalidate(&(parent.drive.clone(), parent.path.clone()));
                Ok(())
            }
            Response::Error {
                http_status, code, ..
            } => {
                let c = code.as_deref().map(crate::errno::ErrorCode::parse_code);
                Err(crate::errno::map(http_status, c))
            }
            _ => Err(libc::EIO),
        }
    }

    pub async fn rename_path(
        &self,
        parent_ino: u64,
        name: &str,
        newparent_ino: u64,
        newname: &str,
    ) -> std::result::Result<(), i32> {
        let parent = self.get_inode(parent_ino).await.ok_or(libc::ENOENT)?;
        let newparent = self.get_inode(newparent_ino).await.ok_or(libc::ENOENT)?;
        if parent_ino == ROOT_INODE || newparent_ino == ROOT_INODE {
            return Err(libc::EROFS);
        }
        if parent.drive != newparent.drive {
            // Cross-drive renames aren't supported in v1; surface EXDEV so
            // userspace `mv` falls back to copy+remove.
            return Err(libc::EXDEV);
        }
        let from = join_path(&parent.path, name);
        let to = join_path(&newparent.path, newname);
        let req = Request::Rename {
            drive: parent.drive.clone(),
            from_path: from.clone(),
            to_drive: parent.drive.clone(),
            to_path: to.clone(),
        };
        match self.ipc.send(req).await.map_err(|_| libc::EIO)? {
            Response::Ok => {
                self.detach(&parent.drive, &from).await;
                self.detach(&parent.drive, &to).await;
                self.readdir_cache
                    .invalidate(&(parent.drive.clone(), parent.path.clone()));
                self.readdir_cache
                    .invalidate(&(newparent.drive.clone(), newparent.path.clone()));
                Ok(())
            }
            Response::Error {
                http_status, code, ..
            } => {
                let c = code.as_deref().map(crate::errno::ErrorCode::parse_code);
                Err(crate::errno::map(http_status, c))
            }
            _ => Err(libc::EIO),
        }
    }

    pub async fn mkdir_path(
        &self,
        parent_ino: u64,
        name: &str,
    ) -> std::result::Result<FsNode, i32> {
        let parent = self.get_inode(parent_ino).await.ok_or(libc::ENOENT)?;
        if parent_ino == ROOT_INODE {
            // Drive creation goes through the CLI, not the mount.
            return Err(libc::EROFS);
        }
        let path = join_path(&parent.path, name);
        let req = Request::Mkdir {
            drive: parent.drive.clone(),
            path: path.clone(),
        };
        match self.ipc.send(req).await.map_err(|_| libc::EIO)? {
            Response::Ok => {
                let node = FsNode {
                    inode: 0,
                    kind: NodeKind::Dir,
                    drive: parent.drive.clone(),
                    path,
                    head_version: None,
                    content_hash: None,
                    size: 0,
                    mtime_unix: now_unix(),
                };
                let ino = self.insert_inode(node.clone()).await;
                self.readdir_cache
                    .invalidate(&(parent.drive.clone(), parent.path.clone()));
                Ok(FsNode { inode: ino, ..node })
            }
            Response::Error {
                http_status, code, ..
            } => {
                let c = code.as_deref().map(crate::errno::ErrorCode::parse_code);
                Err(crate::errno::map(http_status, c))
            }
            _ => Err(libc::EIO),
        }
    }

    pub async fn rmdir_path(&self, parent_ino: u64, name: &str) -> std::result::Result<(), i32> {
        let parent = self.get_inode(parent_ino).await.ok_or(libc::ENOENT)?;
        if parent_ino == ROOT_INODE {
            return Err(libc::EROFS);
        }
        let path = join_path(&parent.path, name);
        let req = Request::Rmdir {
            drive: parent.drive.clone(),
            path: path.clone(),
        };
        match self.ipc.send(req).await.map_err(|_| libc::EIO)? {
            Response::Ok => {
                self.detach(&parent.drive, &path).await;
                self.readdir_cache
                    .invalidate(&(parent.drive.clone(), parent.path.clone()));
                Ok(())
            }
            Response::Error {
                http_status, code, ..
            } => {
                let c = code.as_deref().map(crate::errno::ErrorCode::parse_code);
                Err(crate::errno::map(http_status, c))
            }
            _ => Err(libc::EIO),
        }
    }

    pub async fn readlink_root_current(&self) -> std::result::Result<String, i32> {
        match self
            .ipc
            .send(Request::DefaultDriveSlug)
            .await
            .map_err(|_| libc::EIO)?
        {
            Response::DefaultDriveSlug(Some(slug)) => Ok(current_symlink_target(&slug)),
            Response::DefaultDriveSlug(None) => Err(libc::ENOENT),
            Response::Error {
                http_status, code, ..
            } => {
                let c = code.as_deref().map(crate::errno::ErrorCode::parse_code);
                Err(crate::errno::map(http_status, c))
            }
            _ => Err(libc::EIO),
        }
    }

    /// Delete kept copies of failed saves (see `keep_unsaved`) after 30 days.
    pub fn gc_unsaved(home: &std::path::Path) {
        const KEEP_SECS: i64 = 30 * 24 * 3600;
        for ent in std::fs::read_dir(home.join("unsaved"))
            .into_iter()
            .flatten()
        {
            let Ok(ent) = ent else { continue };
            // The name starts with the time of the failed save. The file has the
            // time of its last write, which can be much older.
            let name = ent.file_name();
            let failed = name
                .to_str()
                .and_then(|n| n.split('-').next()?.parse().ok());
            if failed.is_some_and(|at: i64| now_unix() - at > KEEP_SECS) {
                let _ = std::fs::remove_file(ent.path());
            }
        }
    }

    /// Per-pid temp-dir GC. Call on startup to clean dead-PID dirs in
    /// `${AGENT_FS_HOME}/mount/`. Best-effort; failures are logged not
    /// fatal. Skips our own PID (so we never wipe the workdir we're
    /// about to use ourselves), names that don't parse as a PID, and
    /// non-positive integers (`kill(0, ...)` is a process-group check
    /// on Unix and `kill(-1, 0)` would target every process — neither
    /// is a valid filename anyway, but we defend explicitly).
    pub fn gc_dead_pid_dirs(home: &std::path::Path) {
        let mount_dir = home.join("mount");
        let Ok(entries) = std::fs::read_dir(&mount_dir) else {
            return;
        };
        let self_pid = std::process::id();
        for ent in entries.flatten() {
            let name = ent.file_name();
            let Some(name) = name.to_str() else { continue };
            let Ok(pid) = name.parse::<i32>() else {
                continue;
            };
            if pid <= 0 || pid as u32 == self_pid {
                continue;
            }
            if !pid_alive(pid) {
                if let Err(e) = std::fs::remove_dir_all(ent.path()) {
                    tracing::warn!(error = %e, pid, "gc: remove dead-pid workdir failed");
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// fuser::Filesystem trait impl on a newtype around `Arc<AgentFsFs<I>>`.
//
// The newtype is required so the trait impl can `Clone` the inner Arc into
// per-callback closures (the trait callbacks take `&self`, not `&mut self`).
// ---------------------------------------------------------------------------

pub struct FuserAdapter<I: IpcTrait + ?Sized> {
    pub inner: Arc<AgentFsFs<I>>,
}

impl<I: IpcTrait + ?Sized> FuserAdapter<I> {
    pub fn new(fs: AgentFsFs<I>) -> Self
    where
        I: Sized,
    {
        Self {
            inner: Arc::new(fs),
        }
    }

    /// Construct from an already-`Arc`'d `AgentFsFs`. Required when the
    /// inner type is unsized (`AgentFsFs<dyn IpcTrait>`), since the `Sized`
    /// constructor above can't move an unsized value by value.
    pub fn from_arc(fs: Arc<AgentFsFs<I>>) -> Self {
        Self { inner: fs }
    }
}

const TTL: Duration = Duration::from_secs(1);

fn make_file_attr(
    ino: u64,
    kind: NodeKind,
    size: u64,
    mtime_unix: i64,
    mode: u32,
    uid: u32,
    gid: u32,
) -> fuser::FileAttr {
    let mtime = unix_to_systemtime(mtime_unix);
    fuser::FileAttr {
        ino: fuser::INodeNo(ino),
        size,
        blocks: size.div_ceil(512),
        atime: mtime,
        mtime,
        ctime: mtime,
        crtime: mtime,
        kind: match kind {
            NodeKind::File => fuser::FileType::RegularFile,
            NodeKind::Dir => fuser::FileType::Directory,
            NodeKind::Symlink => fuser::FileType::Symlink,
        },
        perm: mode as u16,
        nlink: if matches!(kind, NodeKind::Dir) { 2 } else { 1 },
        uid,
        gid,
        rdev: 0,
        blksize: 4096,
        flags: 0,
    }
}

impl<I: IpcTrait + ?Sized> fuser::Filesystem for FuserAdapter<I> {
    fn init(
        &mut self,
        _req: &fuser::Request,
        config: &mut fuser::KernelConfig,
    ) -> std::result::Result<(), std::io::Error> {
        // Get O_TRUNC in `open`. Otherwise the kernel sends it as a `setattr`
        // without a file handle, after the `open` made its working copy.
        let _ = config.add_capabilities(fuser::InitFlags::FUSE_ATOMIC_O_TRUNC);
        tracing::info!("fuse init");
        Ok(())
    }

    fn destroy(&mut self) {
        tracing::info!("fuse destroy");
        // Clean up our per-pid working-copy dir on the way out.
        let workdir = self.inner.mount_workdir.clone();
        let _ = std::fs::remove_dir_all(&workdir);
    }

    fn lookup(
        &self,
        _req: &fuser::Request,
        parent: fuser::INodeNo,
        name: &OsStr,
        reply: fuser::ReplyEntry,
    ) {
        let inner = self.inner.clone();
        let name = match name.to_str() {
            Some(n) => n.to_string(),
            None => {
                reply.error(fuser::Errno::EINVAL);
                return;
            }
        };
        let handle = inner.handle.clone();
        match handle.block_on(inner.resolve_child(parent.0, &name)) {
            Ok(node) => {
                let (kind, size, mtime, mode) = (
                    node.kind,
                    node.size,
                    node.mtime_unix,
                    match node.kind {
                        NodeKind::Dir => 0o755,
                        NodeKind::File => 0o644,
                        NodeKind::Symlink => 0o777,
                    },
                );
                let attr =
                    make_file_attr(node.inode, kind, size, mtime, mode, inner.uid, inner.gid);
                reply.entry(&TTL, &attr, fuser::Generation(0));
            }
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn getattr(
        &self,
        _req: &fuser::Request,
        ino: fuser::INodeNo,
        fh: Option<fuser::FileHandle>,
        reply: fuser::ReplyAttr,
    ) {
        let inner = self.inner.clone();
        let handle = inner.handle.clone();
        match handle.block_on(inner.stat_inode(ino.0, fh.map(|fh| fh.0))) {
            Ok((kind, size, mtime, mode, ttl)) => {
                let attr = make_file_attr(ino.0, kind, size, mtime, mode, inner.uid, inner.gid);
                reply.attr(&ttl, &attr);
            }
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn setattr(
        &self,
        _req: &fuser::Request,
        ino: fuser::INodeNo,
        _mode: Option<u32>,
        _uid: Option<u32>,
        _gid: Option<u32>,
        size: Option<u64>,
        _atime: Option<fuser::TimeOrNow>,
        _mtime: Option<fuser::TimeOrNow>,
        _ctime: Option<SystemTime>,
        fh: Option<fuser::FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<fuser::BsdFileFlags>,
        reply: fuser::ReplyAttr,
    ) {
        let inner = self.inner.clone();
        // We accept chmod/chown/utimens as no-ops (return current attrs).
        // A truncate is real: in the working copy when it comes with a handle,
        // on the stored file when it does not.
        if let Some(size) = size {
            let done = inner.handle.block_on(async {
                if let Some(fh) = fh {
                    return inner.truncate_local(fh.0, size).await;
                }
                let node = inner.get_inode(ino.0).await.ok_or(libc::ENOENT)?;
                inner.truncate_path(&node.drive, &node.path, size).await
            });
            if let Err(e) = done {
                reply.error(map_errno(e));
                return;
            }
        }
        let handle = inner.handle.clone();
        match handle.block_on(inner.stat_inode(ino.0, fh.map(|fh| fh.0))) {
            Ok((kind, size, mtime, mode, ttl)) => {
                let attr = make_file_attr(ino.0, kind, size, mtime, mode, inner.uid, inner.gid);
                reply.attr(&ttl, &attr);
            }
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn readlink(&self, _req: &fuser::Request, ino: fuser::INodeNo, reply: fuser::ReplyData) {
        let inner = self.inner.clone();
        let handle = inner.handle.clone();
        // Only the synthetic root "/current" is a symlink in v1.
        let node = match handle.block_on(inner.get_inode(ino.0)) {
            Some(n) => n,
            None => {
                reply.error(fuser::Errno::ENOENT);
                return;
            }
        };
        if !matches!(node.kind, NodeKind::Symlink) {
            reply.error(fuser::Errno::EINVAL);
            return;
        }
        match handle.block_on(inner.readlink_root_current()) {
            Ok(target) => reply.data(target.as_bytes()),
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn mkdir(
        &self,
        _req: &fuser::Request,
        parent: fuser::INodeNo,
        name: &OsStr,
        _mode: u32,
        _umask: u32,
        reply: fuser::ReplyEntry,
    ) {
        let inner = self.inner.clone();
        let name = match name.to_str() {
            Some(n) => n.to_string(),
            None => {
                reply.error(fuser::Errno::EINVAL);
                return;
            }
        };
        let handle = inner.handle.clone();
        match handle.block_on(inner.mkdir_path(parent.0, &name)) {
            Ok(node) => {
                let attr = make_file_attr(
                    node.inode,
                    node.kind,
                    node.size,
                    node.mtime_unix,
                    0o755,
                    inner.uid,
                    inner.gid,
                );
                reply.entry(&TTL, &attr, fuser::Generation(0));
            }
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn unlink(
        &self,
        _req: &fuser::Request,
        parent: fuser::INodeNo,
        name: &OsStr,
        reply: fuser::ReplyEmpty,
    ) {
        let inner = self.inner.clone();
        let name = match name.to_str() {
            Some(n) => n.to_string(),
            None => {
                reply.error(fuser::Errno::EINVAL);
                return;
            }
        };
        let handle = inner.handle.clone();
        match handle.block_on(inner.unlink_path(parent.0, &name)) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn rmdir(
        &self,
        _req: &fuser::Request,
        parent: fuser::INodeNo,
        name: &OsStr,
        reply: fuser::ReplyEmpty,
    ) {
        let inner = self.inner.clone();
        let name = match name.to_str() {
            Some(n) => n.to_string(),
            None => {
                reply.error(fuser::Errno::EINVAL);
                return;
            }
        };
        let handle = inner.handle.clone();
        match handle.block_on(inner.rmdir_path(parent.0, &name)) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn rename(
        &self,
        _req: &fuser::Request,
        parent: fuser::INodeNo,
        name: &OsStr,
        newparent: fuser::INodeNo,
        newname: &OsStr,
        _flags: fuser::RenameFlags,
        reply: fuser::ReplyEmpty,
    ) {
        let inner = self.inner.clone();
        let (name, newname) = match (name.to_str(), newname.to_str()) {
            (Some(a), Some(b)) => (a.to_string(), b.to_string()),
            _ => {
                reply.error(fuser::Errno::EINVAL);
                return;
            }
        };
        let handle = inner.handle.clone();
        match handle.block_on(inner.rename_path(parent.0, &name, newparent.0, &newname)) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn open(
        &self,
        req: &fuser::Request,
        ino: fuser::INodeNo,
        flags: fuser::OpenFlags,
        reply: fuser::ReplyOpen,
    ) {
        let inner = self.inner.clone();
        let handle = inner.handle.clone();
        let node = match handle.block_on(inner.get_inode(ino.0)) {
            Some(n) => n,
            None => {
                reply.error(fuser::Errno::ENOENT);
                return;
            }
        };
        if !matches!(node.kind, NodeKind::File) {
            reply.error(fuser::Errno::EISDIR);
            return;
        }
        let opened = handle.block_on(async {
            if flags.0 & libc::O_TRUNC != 0 {
                inner.open_and_truncate(&node.drive, &node.path).await
            } else {
                inner.open_for_read(&node.drive, &node.path).await
            }
        });
        match opened {
            Ok(fh) => {
                handle.block_on(inner.set_opener(fh, process_of(req.pid())));
                reply.opened(fuser::FileHandle(fh), fuser::FopenFlags::empty());
            }
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn read(
        &self,
        _req: &fuser::Request,
        _ino: fuser::INodeNo,
        fh: fuser::FileHandle,
        offset: u64,
        size: u32,
        _flags: fuser::OpenFlags,
        _lock_owner: Option<fuser::LockOwner>,
        reply: fuser::ReplyData,
    ) {
        let inner = self.inner.clone();
        let handle = inner.handle.clone();
        match handle.block_on(inner.read_local(fh.0, offset, size)) {
            Ok(bytes) => reply.data(&bytes),
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn write(
        &self,
        _req: &fuser::Request,
        _ino: fuser::INodeNo,
        fh: fuser::FileHandle,
        offset: u64,
        data: &[u8],
        _write_flags: fuser::WriteFlags,
        flags: fuser::OpenFlags,
        _lock_owner: Option<fuser::LockOwner>,
        reply: fuser::ReplyWrite,
    ) {
        let inner = self.inner.clone();
        let handle = inner.handle.clone();
        let written = handle.block_on(async {
            if flags.0 & libc::O_APPEND != 0 {
                inner.append_local(fh.0, data).await
            } else {
                inner.write_local(fh.0, offset, data).await
            }
        });
        match written {
            Ok(n) => reply.written(n),
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn flush(
        &self,
        req: &fuser::Request,
        _ino: fuser::INodeNo,
        fh: fuser::FileHandle,
        _lock_owner: fuser::LockOwner,
        reply: fuser::ReplyEmpty,
    ) {
        let inner = self.inner.clone();
        let caller = process_of(req.pid());
        match inner.handle.block_on(inner.flush_close(fh.0, caller)) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn release(
        &self,
        _req: &fuser::Request,
        _ino: fuser::INodeNo,
        fh: fuser::FileHandle,
        _flags: fuser::OpenFlags,
        _lock_owner: Option<fuser::LockOwner>,
        _flush: bool,
        reply: fuser::ReplyEmpty,
    ) {
        let inner = self.inner.clone();
        let handle = inner.handle.clone();
        match handle.block_on(inner.release_close(fh.0)) {
            Ok(_) => reply.ok(),
            Err(e) => reply.error(map_errno(e)),
        }
    }

    fn create(
        &self,
        req: &fuser::Request,
        parent: fuser::INodeNo,
        name: &OsStr,
        _mode: u32,
        _umask: u32,
        _flags: i32,
        reply: fuser::ReplyCreate,
    ) {
        let inner = self.inner.clone();
        let handle = inner.handle.clone();
        let name = match name.to_str() {
            Some(n) => n.to_string(),
            None => {
                reply.error(fuser::Errno::EINVAL);
                return;
            }
        };
        let parent_node = match handle.block_on(inner.get_inode(parent.0)) {
            Some(n) => n,
            None => {
                reply.error(fuser::Errno::ENOENT);
                return;
            }
        };
        if parent.0 == ROOT_INODE {
            reply.error(fuser::Errno::EROFS);
            return;
        }
        let path = join_path(&parent_node.path, &name);
        let fh = match handle.block_on(inner.create_local(&parent_node.drive, &path)) {
            Ok(h) => h,
            Err(e) => {
                reply.error(map_errno(e));
                return;
            }
        };
        handle.block_on(inner.set_opener(fh, process_of(req.pid())));
        // Mint an inode for the new file. Until release_close runs the file
        // has no remote head; we record size=0/mtime=now optimistically.
        let node = FsNode {
            inode: 0,
            kind: NodeKind::File,
            drive: parent_node.drive.clone(),
            path: path.clone(),
            head_version: None,
            content_hash: None,
            size: 0,
            mtime_unix: now_unix(),
        };
        let ino_handle = handle.clone();
        let ino = ino_handle.block_on(inner.insert_inode(node.clone()));
        let attr = make_file_attr(
            ino,
            NodeKind::File,
            0,
            now_unix(),
            0o644,
            inner.uid,
            inner.gid,
        );
        reply.created(
            &TTL,
            &attr,
            fuser::Generation(0),
            fuser::FileHandle(fh),
            fuser::FopenFlags::empty(),
        );
    }

    fn readdir(
        &self,
        _req: &fuser::Request,
        ino: fuser::INodeNo,
        _fh: fuser::FileHandle,
        offset: u64,
        mut reply: fuser::ReplyDirectory,
    ) {
        let inner = self.inner.clone();
        let handle = inner.handle.clone();
        let entries = match handle.block_on(inner.readdir_entries(ino.0)) {
            Ok(v) => v,
            Err(e) => {
                reply.error(map_errno(e));
                return;
            }
        };
        // Synthesize "." and ".." at offsets 0 and 1; real entries start at 2.
        let synthetic = vec![
            (ino.0, ".".to_string(), NodeKind::Dir),
            (ino.0, "..".to_string(), NodeKind::Dir),
        ];
        let all: Vec<(u64, String, NodeKind)> = synthetic.into_iter().chain(entries).collect();
        for (i, (cino, name, kind)) in all.into_iter().enumerate().skip(offset as usize) {
            let ftype = match kind {
                NodeKind::Dir => fuser::FileType::Directory,
                NodeKind::File => fuser::FileType::RegularFile,
                NodeKind::Symlink => fuser::FileType::Symlink,
            };
            if reply.add(fuser::INodeNo(cino), (i + 1) as u64, ftype, name.as_str()) {
                break;
            }
        }
        reply.ok();
    }

    // No-op stubs (return Ok with current attrs or just Ok). Keeps shell
    // tooling happy without modifying the filesystem.
    fn fsync(
        &self,
        _req: &fuser::Request,
        _ino: fuser::INodeNo,
        _fh: fuser::FileHandle,
        _datasync: bool,
        reply: fuser::ReplyEmpty,
    ) {
        reply.ok();
    }

    fn fsyncdir(
        &self,
        _req: &fuser::Request,
        _ino: fuser::INodeNo,
        _fh: fuser::FileHandle,
        _datasync: bool,
        reply: fuser::ReplyEmpty,
    ) {
        reply.ok();
    }

    fn access(
        &self,
        _req: &fuser::Request,
        _ino: fuser::INodeNo,
        _mask: fuser::AccessFlags,
        reply: fuser::ReplyEmpty,
    ) {
        reply.ok();
    }
}

fn map_errno(e: i32) -> fuser::Errno {
    // Map libc errno into fuser::Errno. fuser's Errno is a thin wrapper
    // around the integer; we round-trip via the i32.
    fuser::Errno::from_i32(e)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn set_len(p: &std::path::Path, size: u64) -> std::result::Result<(), i32> {
    let f = std::fs::OpenOptions::new().write(true).open(p);
    f.and_then(|f| f.set_len(size)).map_err(|_| libc::EIO)
}

fn write_perm_0600(p: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(p)?;
    f.write_all(bytes)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(out, "{:02x}", b);
    }
    out
}

fn parent_dir(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) => "/",
        Some(i) => &path[..i],
        None => "/",
    }
}

fn join_path(parent: &str, name: &str) -> String {
    if parent == "/" {
        format!("/{}", name)
    } else if parent.ends_with('/') {
        format!("{}{}", parent, name)
    } else {
        format!("{}/{}", parent, name)
    }
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn unix_to_systemtime(secs: i64) -> SystemTime {
    if secs >= 0 {
        UNIX_EPOCH + Duration::from_secs(secs as u64)
    } else {
        UNIX_EPOCH - Duration::from_secs((-secs) as u64)
    }
}

fn pid_alive(pid: i32) -> bool {
    // kill(pid, 0): returns 0 if signalable, -1 with ESRCH if not.
    // SAFETY: this is the documented liveness check.
    let r = unsafe { libc::kill(pid, 0) };
    if r == 0 {
        return true;
    }
    // EPERM means the process exists but we can't signal it — still alive.
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// The process of a thread: the kernel names the calling thread in a request.
fn process_of(tid: u32) -> Option<u32> {
    let status = std::fs::read_to_string(format!("/proc/{tid}/status")).ok()?;
    let tgid = status.lines().find_map(|l| l.strip_prefix("Tgid:"))?;
    tgid.trim().parse().ok()
}

/// Does process `pid` have a file open for writing whose path ends with `file`?
/// During a `flush`, the descriptor that closes is gone from this list already.
/// Reads the links only: a `stat` of the file would wait for this mount itself.
fn writes_to(pid: u32, file: &str) -> bool {
    let fds = std::fs::read_dir(format!("/proc/{pid}/fd"));
    fds.into_iter().flatten().flatten().any(|fd| {
        let writable = fd.metadata().is_ok_and(|m| m.mode() & 0o200 != 0);
        writable && std::fs::read_link(fd.path()).is_ok_and(|to| to.ends_with(file))
    })
}

// ---------------------------------------------------------------------------
// Tests — drive the inner FS with a MockIpc to cover the working-copy paths
// and the new callback-helper methods.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::{DirEntry, DriveInfo, MockIpc};
    use std::sync::Arc;
    use tempfile::TempDir;

    fn build(
        handler: impl Fn(Request) -> Response + Send + Sync + 'static,
    ) -> (AgentFsFs<MockIpc>, TempDir, Arc<MockIpc>) {
        let tmp = TempDir::new().unwrap();
        let workdir = tmp
            .path()
            .join("mount")
            .join(std::process::id().to_string());
        std::fs::create_dir_all(&workdir).unwrap();
        let ipc = Arc::new(MockIpc::new(handler));
        let handle = Handle::current();
        let fs = AgentFsFs::new(handle, ipc.clone(), workdir, std::process::id());
        (fs, tmp, ipc)
    }

    #[tokio::test]
    async fn a_new_file_that_is_held_open_can_be_opened_again() {
        let (fs, _tmp, _ipc) = build(|req| match req {
            // The daemon answers a missing file like this.
            Request::GetAttr { .. } => Response::Error {
                http_status: 404,
                code: Some("NOT_FOUND".into()),
                message: String::new(),
            },
            _ => Response::Error {
                http_status: 500,
                code: None,
                message: String::new(),
            },
        });
        let first = fs.create_local("d", "/new.log").await.unwrap();
        fs.write_local(first, 0, b"one\n").await.unwrap();

        let second = fs.open_for_read("d", "/new.log").await.unwrap();
        assert_eq!(fs.read_local(second, 0, 16).await.unwrap(), b"one\n");
        // A reader has nothing to save.
        fs.release_close(second).await.unwrap();

        let third = fs.open_and_truncate("d", "/new.log").await.unwrap();
        assert!(fs.read_local(first, 0, 16).await.unwrap().is_empty());
        assert!(fs.read_local(third, 0, 16).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn create_write_release_round_trips() {
        let (fs, _tmp, ipc) = build(|req| match req {
            Request::OpenWrite {
                bytes: _,
                content_hash,
                ..
            } => Response::OpenWrite {
                version: 1,
                content_hash,
                deduped: false,
            },
            _ => Response::Ok,
        });
        let fh = fs.create_local("brain", "/scratch.md").await.unwrap();
        let n = fs.write_local(fh, 0, b"hello").await.unwrap();
        assert_eq!(n, 5);
        let out = fs.release_close(fh).await.unwrap();
        assert!(out.is_some());
        let (version, hash) = out.unwrap();
        assert_eq!(version, 1);
        assert_eq!(hash, sha256_hex(b"hello"));
        // Confirm IPC saw an OpenWrite with the expected hash.
        let log = ipc.log.lock().await;
        let has_write = log.iter().any(|r| matches!(r, Request::OpenWrite { .. }));
        assert!(has_write);
    }

    #[tokio::test]
    async fn hash_dedup_short_circuits_put() {
        // OpenRead returns "hello"/v3. Caller writes the same bytes back.
        let (fs, _tmp, ipc) = build(move |req| match req {
            Request::OpenRead { .. } => Response::OpenRead {
                bytes: b"hello".to_vec(),
                version: 3,
                content_hash: sha256_hex(b"hello"),
                size: 5,
                mtime_unix: 0,
            },
            _ => Response::Ok,
        });
        let fh = fs.open_for_read("brain", "/h.md").await.unwrap();
        // Mark dirty by writing identical bytes.
        fs.write_local(fh, 0, b"hello").await.unwrap();
        let out = fs.release_close(fh).await.unwrap();
        assert!(out.is_none(), "dedup must short-circuit the PUT");
        // No OpenWrite request should have been sent.
        let log = ipc.log.lock().await;
        assert!(!log.iter().any(|r| matches!(r, Request::OpenWrite { .. })));
    }

    #[tokio::test]
    async fn conflict_returns_eio_and_records() {
        let (fs, _tmp, ipc) = build(|req| match req {
            Request::OpenWrite { .. } => Response::Error {
                http_status: 409,
                code: Some("EDIT_CONFLICT".into()),
                message: "head moved".into(),
            },
            _ => Response::Ok,
        });
        let fh = fs.create_local("brain", "/c.md").await.unwrap();
        fs.write_local(fh, 0, b"x").await.unwrap();
        let err = fs.release_close(fh).await.unwrap_err();
        assert_eq!(err, libc::EIO);
        // RecordConflict must have been sent after the failed OpenWrite.
        let log = ipc.log.lock().await;
        assert!(log
            .iter()
            .any(|r| matches!(r, Request::RecordConflict { .. })));
    }

    #[tokio::test]
    async fn truncate_marks_dirty_and_resizes_local() {
        let (fs, _tmp, _ipc) = build(|_| Response::Ok);
        let fh = fs.create_local("brain", "/t.md").await.unwrap();
        fs.write_local(fh, 0, b"abcdef").await.unwrap();
        fs.truncate_local(fh, 3).await.unwrap();
        let buf = fs.read_local(fh, 0, 10).await.unwrap();
        assert_eq!(buf, b"abc");
    }

    #[tokio::test]
    async fn resolve_child_at_root_maps_drive_to_inode() {
        let (fs, _tmp, _ipc) = build(|req| match req {
            Request::ListDrives => Response::Drives(vec![DriveInfo {
                slug: "brain".into(),
                id: "d1".into(),
                org_id: "o1".into(),
            }]),
            _ => Response::Ok,
        });
        let node = fs.resolve_child(ROOT_INODE, "brain").await.unwrap();
        assert_eq!(node.drive, "brain");
        assert_eq!(node.kind, NodeKind::Dir);
        assert!(node.inode >= 2);
    }

    #[tokio::test]
    async fn resolve_child_below_root_uses_get_attr() {
        let (fs, _tmp, _ipc) = build(|req| match req {
            Request::ListDrives => Response::Drives(vec![DriveInfo {
                slug: "brain".into(),
                id: "d1".into(),
                org_id: "o1".into(),
            }]),
            Request::GetAttr { .. } => Response::Attr(AttrInfo {
                kind: NodeKind::File,
                size: 42,
                mtime_unix: 1700000000,
                version: Some(2),
                content_hash: Some("abc".into()),
            }),
            _ => Response::Ok,
        });
        let drive_node = fs.resolve_child(ROOT_INODE, "brain").await.unwrap();
        let file_node = fs.resolve_child(drive_node.inode, "x.md").await.unwrap();
        assert_eq!(file_node.kind, NodeKind::File);
        assert_eq!(file_node.size, 42);
        assert_eq!(file_node.path, "/x.md");
    }

    #[tokio::test]
    async fn readdir_root_lists_drives_plus_current_symlink() {
        let (fs, _tmp, _ipc) = build(|req| match req {
            Request::ListDrives => Response::Drives(vec![
                DriveInfo {
                    slug: "alpha".into(),
                    id: "d1".into(),
                    org_id: "o1".into(),
                },
                DriveInfo {
                    slug: "beta".into(),
                    id: "d2".into(),
                    org_id: "o1".into(),
                },
            ]),
            _ => Response::Ok,
        });
        let entries = fs.readdir_entries(ROOT_INODE).await.unwrap();
        assert_eq!(entries.len(), 3);
        assert!(entries.iter().any(|(_, n, _)| n == "alpha"));
        assert!(entries.iter().any(|(_, n, _)| n == "beta"));
        assert!(entries
            .iter()
            .any(|(_, n, k)| n == "current" && *k == NodeKind::Symlink));
    }

    #[tokio::test]
    async fn readdir_drive_dir_caches_and_forwards_to_ipc() {
        let (fs, _tmp, ipc) = build(|req| match req {
            Request::ListDrives => Response::Drives(vec![DriveInfo {
                slug: "brain".into(),
                id: "d1".into(),
                org_id: "o1".into(),
            }]),
            Request::ReadDir { .. } => Response::DirEntries(vec![DirEntry {
                name: "x.md".into(),
                kind: NodeKind::File,
                size: 1,
                mtime_unix: 0,
                version: None,
                content_hash: None,
            }]),
            _ => Response::Ok,
        });
        let drive_node = fs.resolve_child(ROOT_INODE, "brain").await.unwrap();
        let _ = fs.readdir_entries(drive_node.inode).await.unwrap();
        // Second call should hit the readdir cache.
        let _ = fs.readdir_entries(drive_node.inode).await.unwrap();
        let log = ipc.log.lock().await;
        let read_dir_calls = log
            .iter()
            .filter(|r| matches!(r, Request::ReadDir { .. }))
            .count();
        assert_eq!(read_dir_calls, 1, "second readdir must hit the cache");
    }

    #[tokio::test]
    async fn unlink_forwards_to_ipc_and_busts_cache() {
        let (fs, _tmp, ipc) = build(|req| match req {
            Request::ListDrives => Response::Drives(vec![DriveInfo {
                slug: "brain".into(),
                id: "d1".into(),
                org_id: "o1".into(),
            }]),
            Request::Unlink { .. } => Response::Ok,
            _ => Response::Ok,
        });
        let drive_node = fs.resolve_child(ROOT_INODE, "brain").await.unwrap();
        fs.unlink_path(drive_node.inode, "old.md").await.unwrap();
        let log = ipc.log.lock().await;
        assert!(log.iter().any(|r| matches!(r, Request::Unlink { .. })));
    }

    #[tokio::test]
    async fn rename_within_drive_forwards_to_ipc() {
        let (fs, _tmp, ipc) = build(|req| match req {
            Request::ListDrives => Response::Drives(vec![DriveInfo {
                slug: "brain".into(),
                id: "d1".into(),
                org_id: "o1".into(),
            }]),
            Request::Rename { .. } => Response::Ok,
            _ => Response::Ok,
        });
        let drive_node = fs.resolve_child(ROOT_INODE, "brain").await.unwrap();
        fs.rename_path(drive_node.inode, "a.md", drive_node.inode, "b.md")
            .await
            .unwrap();
        let log = ipc.log.lock().await;
        assert!(log.iter().any(|r| matches!(r, Request::Rename { .. })));
    }

    #[tokio::test]
    async fn mkdir_root_returns_erofs() {
        let (fs, _tmp, _ipc) = build(|_| Response::Ok);
        let err = fs.mkdir_path(ROOT_INODE, "new-drive").await.unwrap_err();
        assert_eq!(err, libc::EROFS);
    }

    #[tokio::test]
    async fn readlink_default_drive_returns_relative_target() {
        let (fs, _tmp, _ipc) = build(|req| match req {
            Request::DefaultDriveSlug => Response::DefaultDriveSlug(Some("brain".into())),
            _ => Response::Ok,
        });
        let target = fs.readlink_root_current().await.unwrap();
        assert_eq!(target, "./brain");
    }

    #[test]
    fn parent_dir_extracts_correctly() {
        assert_eq!(parent_dir("/a/b/c.md"), "/a/b");
        assert_eq!(parent_dir("/x.md"), "/");
        assert_eq!(parent_dir("/"), "/");
    }

    #[test]
    fn sha256_hex_deterministic() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn join_path_handles_root_and_nested() {
        assert_eq!(join_path("/", "a"), "/a");
        assert_eq!(join_path("/dir", "a"), "/dir/a");
        assert_eq!(join_path("/dir/", "a"), "/dir/a");
    }
}
