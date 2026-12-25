//! Filesystem smoke tests over `MockIpc`.
//!
//! Real FUSE mounts require `/dev/fuse`, which most CI runners lack. Instead
//! we exercise the open/write/release state machine + the new trait-helper
//! methods that the wired `fuser::Filesystem` callbacks delegate to. The
//! callback wiring itself is a thin block_on shim — covered by these tests
//! by way of the helpers they call.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_fs_fuse::fs::{sha256_hex, AgentFsFs};
use agent_fs_fuse::ipc::{AttrInfo, DirEntry, DriveInfo, MockIpc, NodeKind, Request, Response};
use agent_fs_fuse::layout::ROOT_INODE;
use tempfile::TempDir;
use tokio::runtime::Handle;

fn build_fs(
    handler: impl Fn(Request) -> Response + Send + Sync + 'static,
) -> (AgentFsFs<MockIpc>, TempDir, Arc<MockIpc>) {
    let tmp = TempDir::new().unwrap();
    let workdir = agent_fs_fuse::layout::working_copy_dir(tmp.path(), std::process::id());
    std::fs::create_dir_all(&workdir).unwrap();
    let ipc = Arc::new(MockIpc::new(handler));
    let handle = Handle::current();
    let fs = AgentFsFs::new(handle, ipc.clone(), workdir, std::process::id());
    (fs, tmp, ipc)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn create_then_release_puts_via_ipc() {
    let (fs, _tmp, ipc) = build_fs(|req| match req {
        Request::OpenWrite { content_hash, .. } => Response::OpenWrite {
            version: 7,
            content_hash,
            deduped: false,
        },
        _ => Response::Ok,
    });
    let fh = fs.create_local("brain", "/foo.md").await.unwrap();
    fs.write_local(fh, 0, b"abc").await.unwrap();
    let out = fs.release_close(fh).await.unwrap();
    let (version, hash) = out.expect("release should PUT");
    assert_eq!(version, 7);
    assert_eq!(hash, sha256_hex(b"abc"));

    let log = ipc.log.lock().await;
    assert!(log.iter().any(|r| matches!(
        r,
        Request::OpenWrite { drive, path, .. } if drive == "brain" && path == "/foo.md"
    )));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn idempotent_rewrite_dedups() {
    let (fs, _tmp, ipc) = build_fs(|req| match req {
        Request::OpenRead { .. } => Response::OpenRead {
            bytes: b"same".to_vec(),
            version: 1,
            content_hash: sha256_hex(b"same"),
            size: 4,
            mtime_unix: 0,
        },
        _ => Response::Ok,
    });
    let fh = fs.open_for_read("brain", "/x.md").await.unwrap();
    fs.write_local(fh, 0, b"same").await.unwrap();
    let out = fs.release_close(fh).await.unwrap();
    assert!(out.is_none(), "dedup must skip the PUT");
    let log = ipc.log.lock().await;
    assert!(!log.iter().any(|r| matches!(r, Request::OpenWrite { .. })));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflict_returns_eio() {
    let (fs, _tmp, _ipc) = build_fs(|req| match req {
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
}

// ---------------------------------------------------------------------------
// New wired-callback coverage (Phase 3).
// ---------------------------------------------------------------------------

/// `lookup` of a known path returns a FsNode with attrs from IPC `GetAttr`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lookup_under_drive_returns_attrs_via_get_attr() {
    let (fs, _tmp, ipc) = build_fs(|req| match req {
        Request::ListDrives => Response::Drives(vec![DriveInfo {
            slug: "brain".into(),
            id: "d1".into(),
            org_id: "o1".into(),
        }]),
        Request::GetAttr { .. } => Response::Attr(AttrInfo {
            kind: NodeKind::File,
            size: 99,
            mtime_unix: 1700000000,
            version: Some(4),
            content_hash: Some("h4".into()),
        }),
        _ => Response::Ok,
    });
    let drive = fs.resolve_child(ROOT_INODE, "brain").await.unwrap();
    let node = fs.resolve_child(drive.inode, "doc.md").await.unwrap();
    assert_eq!(node.kind, NodeKind::File);
    assert_eq!(node.size, 99);
    assert_eq!(node.head_version, Some(4));
    let log = ipc.log.lock().await;
    assert!(log.iter().any(|r| matches!(r, Request::GetAttr { .. })));
}

/// Full open + write + release flow exercising read_local, write_local,
/// release_close in sequence — the path the `read`/`write`/`release`
/// callbacks take.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_read_release_flow_round_trips() {
    let (fs, _tmp, ipc) = build_fs(|req| match req {
        Request::OpenRead { .. } => Response::OpenRead {
            bytes: b"old".to_vec(),
            version: 1,
            content_hash: sha256_hex(b"old"),
            size: 3,
            mtime_unix: 0,
        },
        Request::OpenWrite { content_hash, .. } => Response::OpenWrite {
            version: 2,
            content_hash,
            deduped: false,
        },
        _ => Response::Ok,
    });
    let fh = fs.open_for_read("brain", "/x.md").await.unwrap();
    let bytes = fs.read_local(fh, 0, 64).await.unwrap();
    assert_eq!(bytes, b"old");
    fs.write_local(fh, 0, b"new").await.unwrap();
    let out = fs.release_close(fh).await.unwrap();
    let (version, hash) = out.expect("modified close should PUT");
    assert_eq!(version, 2);
    assert_eq!(hash, sha256_hex(b"new"));
    let log = ipc.log.lock().await;
    assert!(log.iter().any(|r| matches!(r, Request::OpenRead { .. })));
    assert!(log.iter().any(|r| matches!(r, Request::OpenWrite { .. })));
}

/// Version and bytes of the file that `one_file` holds.
type Stored = Arc<Mutex<(u64, Vec<u8>)>>;

/// A daemon that holds one file, `/x.md`, and checks `base_version` as the real one does.
fn one_file(bytes: &[u8]) -> (impl Fn(Request) -> Response, Stored) {
    let stored = Arc::new(Mutex::new((3, bytes.to_vec())));
    let file = stored.clone();
    let handler = move |req| {
        let mut file = file.lock().unwrap();
        match req {
            Request::ListDrives => Response::Drives(vec![DriveInfo {
                slug: "brain".into(),
                id: "drive-1".into(),
                org_id: "org-1".into(),
            }]),
            Request::GetAttr { path, .. } if path != "/x.md" => Response::Error {
                http_status: 404,
                code: Some("NOT_FOUND".into()),
                message: "no such file".into(),
            },
            Request::GetAttr { .. } => Response::Attr(AttrInfo {
                kind: NodeKind::File,
                size: file.1.len() as u64,
                mtime_unix: 100,
                version: Some(file.0),
                content_hash: Some(sha256_hex(&file.1)),
            }),
            Request::OpenRead { .. } => Response::OpenRead {
                bytes: file.1.clone(),
                version: file.0,
                content_hash: sha256_hex(&file.1),
                size: file.1.len() as u64,
                mtime_unix: 100,
            },
            Request::OpenWrite { base_version, .. } if base_version != Some(file.0) => {
                Response::Error {
                    http_status: 409,
                    code: Some("EDIT_CONFLICT".into()),
                    message: "head moved".into(),
                }
            }
            Request::OpenWrite {
                bytes,
                content_hash,
                ..
            } => {
                *file = (file.0 + 1, bytes);
                Response::OpenWrite {
                    version: file.0,
                    content_hash,
                    deduped: false,
                }
            }
            _ => Response::Ok,
        }
    };
    (handler, stored)
}

/// `echo b > f` and `: > f`: only the new bytes are left, and the old ones are never fetched.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_with_truncate_drops_the_old_bytes() {
    for new in [&b"b\n"[..], b""] {
        let (handler, stored) = one_file(b"aaaaaaaaaaaaaaaaaaaa\n");
        let (fs, _tmp, ipc) = build_fs(handler);
        let fh = fs.open_and_truncate("brain", "/x.md").await.unwrap();
        // `> f` in a shell: `dup2`, then a close before the first write. Not a version.
        fs.set_opener(fh, Some(7)).await;
        fs.flush_close(fh, Some(7)).await.unwrap();
        fs.write_local(fh, 0, new).await.unwrap();
        fs.release_close(fh).await.unwrap();
        assert_eq!(*stored.lock().unwrap(), (4, new.to_vec()));
        let log = ipc.log.lock().await;
        assert!(!log.iter().any(|r| matches!(r, Request::OpenRead { .. })));
    }
}

/// `cp` of an unchanged file over itself: nothing is sent, unless the server does not tell the hash.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_with_truncate_does_not_upload_the_same_bytes() {
    for (bytes, hash_known, uploads) in
        [(&b"abcd"[..], true, 0), (b"", true, 0), (b"abcd", false, 1)]
    {
        let (handler, stored) = one_file(bytes);
        let (fs, _tmp, ipc) = build_fs(move |req| match handler(req) {
            Response::Attr(a) if !hash_known => Response::Attr(AttrInfo {
                content_hash: None,
                ..a
            }),
            resp => resp,
        });
        let fh = fs.open_and_truncate("brain", "/x.md").await.unwrap();
        fs.write_local(fh, 0, bytes).await.unwrap();
        fs.release_close(fh).await.unwrap();
        assert_eq!(stored.lock().unwrap().1, bytes);
        let log = ipc.log.lock().await;
        let sent = log
            .iter()
            .filter(|r| matches!(r, Request::OpenWrite { .. }));
        assert_eq!(sent.count(), uploads);
    }
}

/// `truncate(path)` with no open file: empty, shorter, longer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn truncate_by_path_saves_the_new_length() {
    for (size, want) in [(0, &b""[..]), (2, b"ab"), (6, b"abcd\0\0")] {
        let (handler, stored) = one_file(b"abcd");
        let (fs, _tmp, _ipc) = build_fs(handler);
        fs.truncate_path("brain", "/x.md", size).await.unwrap();
        assert_eq!(*stored.lock().unwrap(), (4, want.to_vec()));
        assert!(fs.open_files.lock().await.is_empty());
    }
}

/// A writer has the file open: the truncate cuts its copy too, and its close is no conflict.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn truncate_by_path_shrinks_an_open_copy() {
    let (handler, stored) = one_file(b"abcd");
    let (fs, _tmp, _ipc) = build_fs(handler);
    let writer = fs.open_for_read("brain", "/x.md").await.unwrap();
    fs.write_local(writer, 4, b"efgh").await.unwrap();
    fs.truncate_path("brain", "/x.md", 2).await.unwrap();
    assert_eq!(fs.read_local(writer, 0, 64).await.unwrap(), b"ab");

    // `: > f` does the same through `open`.
    let other = fs.open_and_truncate("brain", "/x.md").await.unwrap();
    assert_eq!(fs.read_local(writer, 0, 64).await.unwrap(), b"");
    fs.release_close(other).await.unwrap();
    fs.write_local(writer, 0, b"z").await.unwrap();
    fs.release_close(writer).await.unwrap();
    assert_eq!(stored.lock().unwrap().1, b"z");
}

/// The file is new and still open, so the server does not have it yet: only the copy changes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn truncate_by_path_of_a_new_open_file_sends_nothing() {
    let (fs, _tmp, ipc) = build_fs(|_| Response::Ok);
    let writer = fs.create_local("brain", "/new.md").await.unwrap();
    fs.write_local(writer, 0, b"abcd").await.unwrap();
    fs.truncate_path("brain", "/new.md", 2).await.unwrap();
    assert_eq!(fs.read_local(writer, 0, 64).await.unwrap(), b"ab");
    assert!(ipc.log.lock().await.is_empty());
}

/// An agent changed the file after the writer opened it: a truncate must not hide that conflict.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn truncate_by_path_keeps_a_conflict() {
    let (handler, stored) = one_file(b"abcd");
    let (fs, _tmp, _ipc) = build_fs(handler);
    let writer = fs.open_for_read("brain", "/x.md").await.unwrap();
    *stored.lock().unwrap() = (4, b"agent".to_vec());
    fs.truncate_path("brain", "/x.md", 2).await.unwrap();
    fs.write_local(writer, 0, b"mine").await.unwrap();
    assert_eq!(fs.release_close(writer).await.unwrap_err(), libc::EIO);
    assert_eq!(*stored.lock().unwrap(), (5, b"ag".to_vec()));
}

/// The daemon refuses: the caller gets the error, not a success.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_truncate_is_an_error() {
    let (fs, _tmp, _ipc) = build_fs(|_| Response::Error {
        http_status: 403,
        code: Some("PERMISSION_DENIED".into()),
        message: "viewer".into(),
    });
    for size in [0, 2] {
        let err = fs.truncate_path("brain", "/x.md", size).await.unwrap_err();
        assert_eq!(err, libc::EACCES);
    }
}

/// `create` + `write` + `release` for a brand-new file (no OpenRead).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn create_write_release_for_new_file() {
    let (fs, _tmp, ipc) = build_fs(|req| match req {
        Request::OpenWrite { content_hash, .. } => Response::OpenWrite {
            version: 1,
            content_hash,
            deduped: false,
        },
        _ => Response::Ok,
    });
    let fh = fs.create_local("brain", "/new.md").await.unwrap();
    fs.write_local(fh, 0, b"hello new").await.unwrap();
    let out = fs.release_close(fh).await.unwrap();
    assert!(out.is_some());
    let log = ipc.log.lock().await;
    // Must NOT pre-fetch via OpenRead (it's a create, not an open).
    assert!(!log.iter().any(|r| matches!(r, Request::OpenRead { .. })));
    assert!(log.iter().any(|r| matches!(r, Request::OpenWrite { .. })));
}

/// `unlink` forwards to IPC and busts the parent dir's readdir cache.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unlink_forwards_to_ipc() {
    let (fs, _tmp, ipc) = build_fs(|req| match req {
        Request::ListDrives => Response::Drives(vec![DriveInfo {
            slug: "brain".into(),
            id: "d1".into(),
            org_id: "o1".into(),
        }]),
        Request::Unlink { .. } => Response::Ok,
        _ => Response::Ok,
    });
    let drive = fs.resolve_child(ROOT_INODE, "brain").await.unwrap();
    fs.unlink_path(drive.inode, "stale.md").await.unwrap();
    let log = ipc.log.lock().await;
    assert!(log.iter().any(|r| matches!(
        r,
        Request::Unlink { drive, path } if drive == "brain" && path == "/stale.md"
    )));
}

/// `rename` forwards to IPC with the correct from/to paths.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rename_forwards_to_ipc() {
    let (fs, _tmp, ipc) = build_fs(|req| match req {
        Request::ListDrives => Response::Drives(vec![DriveInfo {
            slug: "brain".into(),
            id: "d1".into(),
            org_id: "o1".into(),
        }]),
        Request::Rename { .. } => Response::Ok,
        _ => Response::Ok,
    });
    let drive = fs.resolve_child(ROOT_INODE, "brain").await.unwrap();
    fs.rename_path(drive.inode, "a.md", drive.inode, "b.md")
        .await
        .unwrap();
    let log = ipc.log.lock().await;
    assert!(log.iter().any(|r| matches!(
        r,
        Request::Rename { from_path, to_path, .. } if from_path == "/a.md" && to_path == "/b.md"
    )));
}

/// `readdir` at the root returns drive entries from `ListDrives` + the
/// `current` symlink.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn readdir_root_returns_drives_plus_current() {
    let (fs, _tmp, _ipc) = build_fs(|req| match req {
        Request::ListDrives => Response::Drives(vec![DriveInfo {
            slug: "alpha".into(),
            id: "d1".into(),
            org_id: "o1".into(),
        }]),
        _ => Response::Ok,
    });
    let entries = fs.readdir_entries(ROOT_INODE).await.unwrap();
    let names: Vec<_> = entries.iter().map(|(_, n, _)| n.as_str()).collect();
    assert!(names.contains(&"alpha"));
    assert!(names.contains(&"current"));
}

/// `readdir` under a drive forwards to IPC `ReadDir` and caches.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn readdir_under_drive_forwards_then_caches() {
    let (fs, _tmp, ipc) = build_fs(|req| match req {
        Request::ListDrives => Response::Drives(vec![DriveInfo {
            slug: "brain".into(),
            id: "d1".into(),
            org_id: "o1".into(),
        }]),
        Request::ReadDir { .. } => Response::DirEntries(vec![DirEntry {
            name: "a.md".into(),
            kind: NodeKind::File,
            size: 5,
            mtime_unix: 0,
            version: None,
            content_hash: None,
        }]),
        _ => Response::Ok,
    });
    let drive = fs.resolve_child(ROOT_INODE, "brain").await.unwrap();
    let _ = fs.readdir_entries(drive.inode).await.unwrap();
    let _ = fs.readdir_entries(drive.inode).await.unwrap();
    let log = ipc.log.lock().await;
    let read_dir_calls = log
        .iter()
        .filter(|r| matches!(r, Request::ReadDir { .. }))
        .count();
    assert_eq!(read_dir_calls, 1, "second readdir must hit the cache");
}

/// `readlink` for the synthetic `current` symlink fetches the default-drive
/// slug from IPC each time.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn readlink_current_returns_default_drive() {
    let (fs, _tmp, ipc) = build_fs(|req| match req {
        Request::DefaultDriveSlug => Response::DefaultDriveSlug(Some("brain".into())),
        _ => Response::Ok,
    });
    let target = fs.readlink_root_current().await.unwrap();
    assert_eq!(target, "./brain");
    let log = ipc.log.lock().await;
    assert!(log.iter().any(|r| matches!(r, Request::DefaultDriveSlug)));
}

/// `mkdir` at root returns EROFS — drive creation is CLI-only.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mkdir_at_root_returns_erofs() {
    let (fs, _tmp, _ipc) = build_fs(|_| Response::Ok);
    let err = fs.mkdir_path(ROOT_INODE, "new-drive").await.unwrap_err();
    assert_eq!(err, libc::EROFS);
}

/// A log writer keeps the file open. A stat that hides its unsaved bytes puts its next append on
/// top of them, because the kernel appends at the size that the stat gave.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stat_by_path_shows_unsaved_bytes() {
    let (handler, stored) = one_file(b"old\n");
    let (fs, _tmp, _ipc) = build_fs(handler);
    let drive = fs.resolve_child(ROOT_INODE, "brain").await.unwrap().inode;
    let ino = fs.resolve_child(drive, "x.md").await.unwrap().inode;
    let writer = fs.open_for_read("brain", "/x.md").await.unwrap();
    fs.append_local(writer, b"one\n").await.unwrap();
    assert_eq!(fs.stat_inode(ino, None).await.unwrap().1, 8);
    assert_eq!(fs.resolve_child(drive, "x.md").await.unwrap().size, 8);
    fs.append_local(writer, b"two\n").await.unwrap();
    fs.release_close(writer).await.unwrap();
    assert_eq!(stored.lock().unwrap().1, b"old\none\ntwo\n");
    assert_eq!(fs.stat_inode(ino, None).await.unwrap().2, 100); // from the server again
}

/// `touch new`, `cp -p`: the server does not know the file until it is closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stat_finds_a_new_file_that_is_still_open() {
    let (handler, _stored) = one_file(b"");
    let (fs, _tmp, _ipc) = build_fs(handler);
    let drive = fs.resolve_child(ROOT_INODE, "brain").await.unwrap().inode;
    let missing = fs.resolve_child(drive, "new.md").await.unwrap_err();
    assert_eq!(missing, libc::ENOENT);
    let fh = fs.create_local("brain", "/new.md").await.unwrap();
    fs.write_local(fh, 0, b"abc").await.unwrap();
    let node = fs.resolve_child(drive, "new.md").await.unwrap();
    assert_eq!((node.kind, node.size), (NodeKind::File, 3));
    assert_eq!(fs.stat_inode(node.inode, None).await.unwrap().1, 3);
}

/// The same file open twice: a handle gets its own copy, a path gets the unsaved one, and the size
/// that only one handle has is not kept by the kernel.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stat_with_a_handle_shows_the_copy_of_that_handle() {
    let (handler, stored) = one_file(b"old\n");
    let (fs, _tmp, _ipc) = build_fs(handler);
    let drive = fs.resolve_child(ROOT_INODE, "brain").await.unwrap().inode;
    let ino = fs.resolve_child(drive, "x.md").await.unwrap().inode;
    let reader = fs.open_for_read("brain", "/x.md").await.unwrap();

    // Changed elsewhere: the clean handle still reads its 4 bytes, a stat by path sees all 6.
    *stored.lock().unwrap() = (4, b"newer\n".to_vec());
    let (_, size, mtime, _, ttl) = fs.stat_inode(ino, Some(reader)).await.unwrap();
    assert_eq!((size, mtime, ttl), (4, 100, Duration::ZERO));
    let (_, size, _, _, ttl) = fs.stat_inode(ino, None).await.unwrap();
    assert_eq!((size, ttl), (6, Duration::from_secs(1)));

    let writer = fs.open_for_read("brain", "/x.md").await.unwrap();
    fs.append_local(writer, b"one\n").await.unwrap();
    let fs = &fs;
    let size = |fh| async move { fs.stat_inode(ino, fh).await.unwrap().1 };
    assert_eq!(size(Some(reader)).await, 4);
    assert_eq!(size(Some(writer)).await, 10);
    assert_eq!(size(None).await, 10);
}

/// `ftruncate` and `fstat` after `rm` or `mv`: the handle's copy answers, not the old path.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stat_with_a_handle_works_after_the_file_is_removed_or_renamed() {
    for rename in [false, true] {
        let (handler, _stored) = one_file(b"old\n");
        let gone = Arc::new(Mutex::new(false));
        let (fs, _tmp, _ipc) = build_fs(move |req| {
            let mut gone = gone.lock().unwrap();
            *gone |= matches!(req, Request::Unlink { .. } | Request::Rename { .. });
            match req {
                Request::GetAttr { .. } if *gone => Response::Error {
                    http_status: 404,
                    code: Some("NOT_FOUND".into()),
                    message: "no such file".into(),
                },
                req => handler(req),
            }
        });
        let drive = fs.resolve_child(ROOT_INODE, "brain").await.unwrap().inode;
        let ino = fs.resolve_child(drive, "x.md").await.unwrap().inode;
        let fh = fs.open_for_read("brain", "/x.md").await.unwrap();
        if rename {
            fs.rename_path(drive, "x.md", drive, "y.md").await.unwrap();
        } else {
            fs.unlink_path(drive, "x.md").await.unwrap();
        }
        fs.truncate_local(fh, 1).await.unwrap();
        let (_, size, _, _, ttl) = fs.stat_inode(ino, Some(fh)).await.unwrap();
        assert_eq!((size, ttl), (1, Duration::from_secs(1)), "rename={rename}");
    }
}

/// The kernel's offset for an append can be the size of another version. The bytes still go to the
/// end of the working copy, also after a truncate.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn append_goes_to_the_end_of_the_working_copy() {
    let (handler, _stored) = one_file(b"old\n");
    let (fs, _tmp, _ipc) = build_fs(handler);
    let fh = fs.open_for_read("brain", "/x.md").await.unwrap();
    fs.append_local(fh, b"one\n").await.unwrap();
    fs.truncate_local(fh, 2).await.unwrap();
    fs.append_local(fh, b"two\n").await.unwrap();
    assert_eq!(fs.read_local(fh, 0, 64).await.unwrap(), b"oltwo\n");
}

/// The kernel never closes a file whose open failed, so its working copy must go at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_open_with_truncate_leaves_no_working_copy() {
    let (daemon, _stored) = one_file(b"abcd");
    let (fs, tmp, _ipc) = build_fs(move |req| match req {
        Request::OpenWrite { .. } => Response::Error {
            http_status: 403,
            code: Some("PERMISSION_DENIED".into()),
            message: "viewer".into(),
        },
        req => daemon(req),
    });
    fs.open_for_read("brain", "/x.md").await.unwrap();
    let err = fs.open_and_truncate("brain", "/x.md").await.unwrap_err();
    assert_eq!(err, libc::EACCES);
    assert_eq!(fs.open_files.lock().await.len(), 1);
    assert_eq!(std::fs::read_dir(&fs.mount_workdir).unwrap().count(), 1);
    // The old bytes are still on the server: there is nothing to keep.
    assert!(!tmp.path().join("unsaved").exists());
}

fn saved(version: u64) -> Response {
    Response::OpenWrite {
        version,
        content_hash: String::new(),
        deduped: false,
    }
}

/// `close()` returns what `flush` returns, and nothing else. A refused save must show there, and
/// its bytes must stay on this machine.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_save_fails_the_close_and_keeps_the_bytes() {
    let (fs, tmp, ipc) = build_fs(|req| match req {
        Request::OpenWrite { .. } => Response::Error {
            http_status: 409,
            code: Some("EDIT_CONFLICT".into()),
            message: "head moved".into(),
        },
        _ => Response::Ok,
    });
    // With the time in front, this name would be too long for a file system.
    let path = format!("/notes/{}-x.md", "é".repeat(120));
    let fh = fs.create_local("brain", &path).await.unwrap();
    fs.set_opener(fh, Some(7)).await;
    fs.write_local(fh, 0, b"mine").await.unwrap();
    assert_eq!(fs.flush_close(fh, Some(7)).await.unwrap_err(), libc::EIO);
    assert_eq!(fs.release_close(fh).await.unwrap_err(), libc::EIO);
    let is_write = |r: &&Request| matches!(r, Request::OpenWrite { .. });
    let writes = ipc.log.lock().await.iter().filter(is_write).count();
    assert_eq!(writes, 1, "the refused bytes are sent once");
    let kept: Vec<_> = std::fs::read_dir(tmp.path().join("unsaved"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(kept.len(), 1);
    assert!(kept[0].to_str().unwrap().ends_with("-x.md"), "{kept:?}");
    assert_eq!(std::fs::read(&kept[0]).unwrap(), b"mine");
}

/// `{ a; b; } > f`: the shell opened the file, and each program closes it as well. One version.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_the_opener_saves_on_flush() {
    let (fs, tmp, ipc) = build_fs(|req| match req {
        Request::OpenWrite { base_version, .. } => saved(base_version.unwrap_or(0) + 1),
        _ => Response::Ok,
    });
    let fh = fs.create_local("brain", "/x.md").await.unwrap();
    fs.set_opener(fh, Some(7)).await;
    fs.flush_close(fh, Some(7)).await.unwrap(); // `dup2` in the shell: no bytes yet
    fs.write_local(fh, 0, b"a").await.unwrap();
    fs.flush_close(fh, Some(8)).await.unwrap(); // a child exits
    fs.flush_close(fh, None).await.unwrap(); // a process that `/proc` does not show
    assert!(ipc.log.lock().await.is_empty());
    fs.flush_close(fh, Some(7)).await.unwrap();

    // Another process still has it open: the rest is saved at the end, on top of version 1.
    fs.write_local(fh, 1, b"b").await.unwrap();
    assert_eq!(fs.release_close(fh).await.unwrap().unwrap().0, 2);
    assert_eq!(ipc.log.lock().await.len(), 2);
    assert!(fs.open_files.lock().await.is_empty());
    assert_eq!(std::fs::read_dir(&fs.mount_workdir).unwrap().count(), 0);
    assert!(!tmp.path().join("unsaved").exists());
}

/// A script with `> build.log` closes a copy of that descriptor for each `echo x >&2`. Only the
/// last one of the process saves, or a long log is uploaded again for each line.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_the_last_descriptor_of_the_opener_saves_on_flush() {
    let (fs, tmp, ipc) = build_fs(|_| saved(1));
    let me = Some(std::process::id());
    let fh = fs.create_local("brain", "/build.log").await.unwrap();
    fs.set_opener(fh, me).await;
    fs.write_local(fh, 0, b"line 1").await.unwrap();

    // Stands in for the same file on the mount.
    let on_mount = tmp.path().join("brain/build.log");
    std::fs::create_dir(tmp.path().join("brain")).unwrap();
    let writer = std::fs::File::create(&on_mount).unwrap();
    fs.flush_close(fh, me).await.unwrap();
    assert!(ipc.log.lock().await.is_empty());

    // A reader of the file has nothing to save, so it does not count.
    drop(writer);
    let _reader = std::fs::File::open(&on_mount).unwrap();
    fs.flush_close(fh, me).await.unwrap();
    assert_eq!(ipc.log.lock().await.len(), 1);
}

/// `touch new`: there are no bytes, but there is a file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_empty_file_is_saved() {
    let (fs, _tmp, ipc) = build_fs(|_| saved(1));
    let fh = fs.create_local("brain", "/__init__.py").await.unwrap();
    assert_eq!(fs.release_close(fh).await.unwrap().unwrap().0, 1);
    assert_eq!(ipc.log.lock().await.len(), 1);
}

#[test]
fn kept_copies_go_away_after_30_days() {
    let home = TempDir::new().unwrap();
    let dir = home.path().join("unsaved");
    std::fs::create_dir(&dir).unwrap();
    let now = std::time::SystemTime::now();
    let unix = now.duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
    let day = 24 * 3600;
    // Each was last written long ago: what counts is when its save failed.
    let kept = [format!("{}-1-a-b.md", unix - 29 * day), "notes.md".into()];
    let gone = format!("{}-2-a.md", unix - 31 * day);
    for name in kept.iter().chain([&gone]) {
        let file = std::fs::File::create(dir.join(name)).unwrap();
        file.set_modified(now - std::time::Duration::from_secs(90 * day))
            .unwrap();
    }
    AgentFsFs::<MockIpc>::gc_unsaved(home.path());
    assert!(kept.iter().all(|name| dir.join(name).exists()));
    assert!(!dir.join(gone).exists());
}

/// Log rotation: after `mv`, `rm` or a move of the directory, the open writer's bytes no longer
/// belong to the old name. A lookup that still finds it makes `>>` take `open`, which fails.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_name_that_left_an_open_dirty_file_is_free_again() {
    for gone in ["mv file", "rm file", "mv dir", "mv over"] {
        let (fs, _tmp, ipc) = build_fs(|req| match req {
            Request::ListDrives => Response::Drives(vec![DriveInfo {
                slug: "brain".into(),
                id: "d1".into(),
                org_id: "o1".into(),
            }]),
            Request::GetAttr { path, .. } if path == "/d" => Response::Attr(AttrInfo {
                kind: NodeKind::Dir,
                size: 0,
                mtime_unix: 0,
                version: None,
                content_hash: None,
            }),
            // The server has no file: each name below only exists as unsaved bytes, or not at all.
            Request::GetAttr { .. } => Response::Error {
                http_status: 404,
                code: Some("NOT_FOUND".into()),
                message: "gone".into(),
            },
            Request::OpenWrite { content_hash, .. } => Response::OpenWrite {
                version: 2,
                content_hash,
                deduped: false,
            },
            _ => Response::Ok,
        });
        let drive = fs.resolve_child(ROOT_INODE, "brain").await.unwrap().inode;
        let dir = fs.resolve_child(drive, "d").await.unwrap().inode;
        let writer = fs.create_local("brain", "/d/x.md").await.unwrap();
        fs.write_local(writer, 0, b"one\n").await.unwrap();
        match gone {
            "mv file" => fs.rename_path(dir, "x.md", dir, "x.md.1").await,
            "rm file" => fs.unlink_path(dir, "x.md").await,
            "mv dir" => fs.rename_path(drive, "d", drive, "d.1").await,
            _ => fs.rename_path(dir, "y.md", dir, "x.md").await,
        }
        .unwrap();
        let found = fs.resolve_child(dir, "x.md").await.map(|n| n.size);
        assert_eq!(found, Err(libc::ENOENT), "{gone}");
        // A truncate of the new file at that name leaves the old writer's bytes alone.
        let new = fs.create_local("brain", "/d/x.md").await.unwrap();
        fs.truncate_path("brain", "/d/x.md", 0).await.unwrap();
        assert_eq!(
            fs.read_local(writer, 0, 64).await.unwrap(),
            b"one\n",
            "{gone}"
        );
        assert_eq!(
            fs.resolve_child(dir, "x.md").await.unwrap().size,
            0,
            "{gone}"
        );
        // The old writer is still uploaded when it closes, and the new file keeps its own size.
        fs.write_local(new, 0, b"new one\n").await.unwrap();
        assert!(fs.release_close(writer).await.unwrap().is_some(), "{gone}");
        assert_eq!(
            fs.resolve_child(dir, "x.md").await.unwrap().size,
            8,
            "{gone}"
        );
        let log = ipc.log.lock().await;
        assert!(
            log.iter().any(|r| matches!(r, Request::OpenWrite { .. })),
            "{gone}"
        );
    }
}

/// Another client removes or renames a file that is held here with unsaved bytes: `>>` and `>`
/// make a new file, and the held bytes are still sent on close. Any other error changes nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_name_that_another_client_removed_is_free_again() {
    for status in [404u16, 500] {
        let (handler, _stored) = one_file(b"old\n");
        let fail = Arc::new(Mutex::new(false));
        let failing = fail.clone();
        let (fs, _tmp, ipc) = build_fs(move |req| match req {
            Request::GetAttr { .. } if *failing.lock().unwrap() => Response::Error {
                http_status: status,
                code: None,
                message: "no".into(),
            },
            req => handler(req),
        });
        let drive = fs.resolve_child(ROOT_INODE, "brain").await.unwrap().inode;
        let holder = fs.open_for_read("brain", "/x.md").await.unwrap();
        fs.append_local(holder, b"one\n").await.unwrap();
        *fail.lock().unwrap() = true;

        let found = fs.resolve_child(drive, "x.md").await.map(|n| n.size);
        if status == 500 {
            assert_eq!(found, Ok(8));
            *fail.lock().unwrap() = false;
            assert_eq!(fs.resolve_child(drive, "x.md").await.unwrap().size, 8);
            continue;
        }
        assert_eq!(found, Err(libc::ENOENT));
        // The name is free, so the kernel creates. The new file answers for it.
        let new = fs.create_local("brain", "/x.md").await.unwrap();
        fs.write_local(new, 0, b"n\n").await.unwrap();
        assert_eq!(fs.resolve_child(drive, "x.md").await.unwrap().size, 2);
        let (_, size, ..) = fs.stat_inode(drive, Some(holder)).await.unwrap();
        assert_eq!(size, 8, "the holder keeps its own bytes");
        fs.release_close(holder).await.unwrap();
        let log = ipc.log.lock().await;
        assert!(log.iter().any(|r| matches!(
            r,
            Request::OpenWrite { base_version: Some(3), bytes, .. } if bytes == b"old\none\n"
        )));
    }
}
