use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock,
};

#[derive(Default)]
pub struct Remaining {
    pub files: Vec<PathBuf>,
    pub truncated: bool,
}

struct Session {
    id: String,
    root: PathBuf,
    query: String,
    cancelled: Arc<AtomicBool>,
    remaining: Option<Remaining>,
}

fn sessions() -> &'static Mutex<HashMap<String, Session>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    SESSIONS.get_or_init(Default::default)
}

pub fn start(
    window: &str,
    id: String,
    root: PathBuf,
    query: &str,
    resume: bool,
) -> (Arc<AtomicBool>, Option<Remaining>) {
    let mut sessions = sessions().lock().unwrap_or_else(|err| err.into_inner());
    let previous = sessions.remove(window);
    let remaining = previous.and_then(|session| {
        session.cancelled.store(true, Ordering::Relaxed);
        if resume && session.id == id && session.root == root && session.query == query {
            session.remaining
        } else {
            None
        }
    });
    let cancelled = Arc::new(AtomicBool::new(false));
    sessions.insert(
        window.to_owned(),
        Session {
            id,
            root,
            query: query.to_owned(),
            cancelled: cancelled.clone(),
            remaining: None,
        },
    );
    (cancelled, remaining)
}

pub fn finish(window: &str, token: &Arc<AtomicBool>, remaining: Remaining) {
    let mut sessions = sessions().lock().unwrap_or_else(|err| err.into_inner());
    if let Some(session) = sessions.get_mut(window) {
        if Arc::ptr_eq(token, &session.cancelled) {
            session.remaining = Some(remaining);
        }
    }
}

pub fn cancel(window: &str, id: Option<&str>) {
    let mut sessions = sessions().lock().unwrap_or_else(|err| err.into_inner());
    if let Some(session) = sessions.get(window) {
        if id.is_none() || id == Some(&session.id) {
            session.cancelled.store(true, Ordering::Relaxed);
            sessions.remove(window);
        }
    }
}

#[test]
fn resume_is_scoped_to_window_query_and_library() {
    let root = PathBuf::from("library");
    let (first, _) = start("w", "1".into(), root.clone(), "query", false);
    finish(
        "w",
        &first,
        Remaining {
            files: vec![root.join("note.md")],
            truncated: false,
        },
    );
    let (next, left) = start("w", "1".into(), root.clone(), "query", true);
    assert_eq!(left.unwrap().files.len(), 1);
    assert!(first.load(Ordering::Relaxed));
    finish("w", &next, Remaining::default());
    let (other, left) = start("w", "2".into(), root, "new", true);
    assert!(left.is_none());
    cancel("w", Some("1"));
    assert!(!other.load(Ordering::Relaxed));
    cancel("w", Some("2"));
    assert!(other.load(Ordering::Relaxed));
}
