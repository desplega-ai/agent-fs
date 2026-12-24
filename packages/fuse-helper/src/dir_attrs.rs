//! Attributes of whole directories, so that a walk does not cost one IPC per file.
//!
//! `ls -l`, `find` and `git status` stat every entry of a directory. One
//! `ReadDir` carries the same attributes as a `GetAttr` per entry, so an answer
//! from it is as good as long as it is no older than `ttl`, which is also how
//! long the kernel keeps a `GetAttr` answer. Callers pass the time that is left
//! on to the kernel, so nothing is served for longer than `ttl` in total.
//!
//! A name that a listing does not have still needs a `GetAttr`: the kernel does
//! not keep a "no such file" answer, so a new file must show at once.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use crate::ipc::{AttrInfo, DirEntry};

#[derive(Debug, PartialEq, Eq)]
pub enum Answer {
    /// The attributes, and how long they may still be kept.
    Found(AttrInfo, Duration),
    /// Not known: send a `GetAttr`.
    Ask,
    /// Not known, and the directory is being walked: send a `ReadDir`.
    List,
}

#[derive(Default)]
struct Dir {
    listed: Option<(Instant, HashMap<String, AttrInfo>)>,
    /// How long the last `ReadDir` took. Outlives `listed`.
    list_cost: Duration,
    /// How long the `GetAttr` calls took since then, each within `ttl` of the
    /// one before.
    ask_cost: Duration,
    last_ask: Option<Instant>,
}

#[derive(Default)]
struct State {
    /// `(drive, directory)` → what is known about it.
    dirs: HashMap<(String, String), Dir>,
    last_change: Option<Instant>,
}

pub struct DirAttrs {
    ttl: Duration,
    state: Mutex<State>,
}

impl DirAttrs {
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            state: Mutex::default(),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn find(&self, drive: &str, dir: &str, name: &str) -> Answer {
        let mut state = self.state();
        // A writer changes the directory between its lookups, so a listing
        // would be thrown away after one use: ask per name, as for a cold path.
        let writing = state.last_change.is_some_and(|t| t.elapsed() < self.ttl);
        let dir = state.dirs.entry((drive.into(), dir.into())).or_default();
        if let Some((at, entries)) = &dir.listed {
            let left = self.ttl.saturating_sub(at.elapsed());
            if !left.is_zero() {
                return entries
                    .get(name)
                    .map_or(Answer::Ask, |attr| Answer::Found(attr.clone(), left));
            }
            dir.listed = None;
        }
        if !dir.last_ask.is_some_and(|t| t.elapsed() < self.ttl) {
            dir.last_ask = None;
            dir.ask_cost = Duration::ZERO;
        }
        // List once the single calls cost as much as a listing does. That is
        // at most twice the cost of the better choice, for a directory of any
        // size and a server at any distance.
        if !writing && dir.last_ask.is_some() && dir.ask_cost >= dir.list_cost {
            return Answer::List;
        }
        Answer::Ask
    }

    /// A `GetAttr` for an entry of `dir` took this long.
    pub fn asked(&self, drive: &str, dir: &str, took: Duration) {
        let mut state = self.state();
        let dir = state.dirs.entry((drive.into(), dir.into())).or_default();
        dir.ask_cost += took;
        dir.last_ask = Some(Instant::now());
    }

    /// A `ReadDir` took this long. `entries` is `None` when it failed.
    pub fn listed(&self, drive: &str, dir: &str, took: Duration, entries: Option<&[DirEntry]>) {
        let attrs = entries.map(attrs_by_name);
        let mut state = self.state();
        let dir = state.dirs.entry((drive.into(), dir.into())).or_default();
        dir.list_cost = took;
        dir.ask_cost = Duration::ZERO;
        dir.last_ask = None;
        dir.listed = attrs.map(|a| (Instant::now(), a));
    }

    /// This mount changed a drive. A write can create parent directories and a
    /// rename moves a whole tree, so no listing survives it.
    pub fn changed(&self) {
        let mut state = self.state();
        state.last_change = Some(Instant::now());
        for dir in state.dirs.values_mut() {
            dir.listed = None;
        }
    }
}

fn attrs_by_name(entries: &[DirEntry]) -> HashMap<String, AttrInfo> {
    entries
        .iter()
        .map(|e| {
            let attr = AttrInfo {
                kind: e.kind,
                size: e.size,
                mtime_unix: e.mtime_unix,
                version: e.version,
                content_hash: e.content_hash.clone(),
            };
            (e.name.clone(), attr)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::NodeKind;

    fn entries(n: usize) -> Vec<DirEntry> {
        (0..n)
            .map(|i| DirEntry {
                name: format!("f{i}"),
                kind: NodeKind::File,
                size: i as u64,
                mtime_unix: 0,
                version: None,
                content_hash: None,
            })
            .collect()
    }

    #[test]
    fn a_listing_answers_for_what_is_left_of_the_ttl() {
        let c = DirAttrs::new(Duration::from_millis(80));
        c.listed("d", "/a", Duration::ZERO, Some(&entries(3)));
        std::thread::sleep(Duration::from_millis(30));
        let Answer::Found(attr, left) = c.find("d", "/a", "f2") else {
            panic!("a fresh listing must answer");
        };
        assert_eq!(attr.size, 2);
        assert!(left <= Duration::from_millis(50), "{left:?}");
        assert_eq!(c.find("d", "/a", "new"), Answer::Ask);
        assert_eq!(c.find("other", "/a", "f2"), Answer::Ask);
        std::thread::sleep(Duration::from_millis(60));
        assert_eq!(c.find("d", "/a", "f2"), Answer::Ask);
    }

    #[test]
    fn lists_once_single_calls_cost_as_much_as_a_listing() {
        let ms = Duration::from_millis;
        let c = DirAttrs::new(ms(60_000));
        assert_eq!(c.find("d", "/a", "f1"), Answer::Ask);
        c.asked("d", "/a", ms(10));
        assert_eq!(c.find("d", "/a", "f1"), Answer::List);

        // Slow to list, whether or not the listing came back.
        c.listed("d", "/a", ms(50), None);
        for _ in 0..5 {
            assert_eq!(c.find("d", "/a", "f1"), Answer::Ask);
            c.asked("d", "/a", ms(10));
        }
        assert_eq!(c.find("d", "/a", "f1"), Answer::List);
    }

    #[test]
    fn single_calls_far_apart_never_list() {
        let c = DirAttrs::new(Duration::from_millis(20));
        for _ in 0..3 {
            assert_eq!(c.find("d", "/a", "f1"), Answer::Ask);
            c.asked("d", "/a", Duration::from_millis(10));
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    #[test]
    fn a_local_change_drops_listings_and_holds_off_new_ones() {
        let c = DirAttrs::new(Duration::from_millis(80));
        c.listed("d", "/a", Duration::ZERO, Some(&entries(3)));
        c.changed();
        for _ in 0..3 {
            assert_eq!(c.find("d", "/a", "f1"), Answer::Ask);
            c.asked("d", "/a", Duration::from_millis(1));
        }
        std::thread::sleep(Duration::from_millis(90));
        assert_eq!(c.find("d", "/a", "f1"), Answer::Ask);
        c.asked("d", "/a", Duration::from_millis(1));
        assert_eq!(c.find("d", "/a", "f1"), Answer::List);
    }
}
