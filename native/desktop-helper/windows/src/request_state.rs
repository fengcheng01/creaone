//! One cancellation token per queued or running RPC. Only the dispatcher uses the thread-local slot.
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Default)]
pub struct Requests(Mutex<BTreeMap<String, Arc<AtomicBool>>>);

thread_local! {
    static CURRENT: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
}

impl Requests {
    pub fn register(&self, id: String) {
        self.0.lock().unwrap().insert(id, Arc::default());
    }

    pub fn cancel(&self, id: &str) {
        if let Some(token) = self.0.lock().unwrap().get(id) {
            token.store(true, Ordering::Release);
        }
    }

    pub fn cancel_all(&self) {
        for token in self.0.lock().unwrap().values() {
            token.store(true, Ordering::Release);
        }
    }

    pub fn dispatch<T>(&self, id: &str, run: impl FnOnce() -> T) -> Option<T> {
        let token = self.0.lock().unwrap().get(id)?.clone();
        CURRENT.set(Some(token));
        let result = (!cancelled()).then(run);
        CURRENT.set(None);
        self.0.lock().unwrap().remove(id);
        result
    }
}

pub fn cancelled() -> bool {
    CURRENT.with(|slot| {
        slot.borrow()
            .as_ref()
            .is_some_and(|token| token.load(Ordering::Acquire))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queued_cancel_does_not_interrupt_another_request_or_get_reset_by_ping() {
        let requests = Requests::default();
        for id in ["active", "ping", "queued", "next"] {
            requests.register(id.into());
        }
        requests
            .dispatch("active", || {
                requests.cancel("queued");
                assert!(!cancelled());
                requests.cancel("active");
                assert!(cancelled());
            })
            .unwrap();
        assert_eq!(requests.dispatch("ping", cancelled), Some(false));
        assert_eq!(
            requests.dispatch("queued", || panic!("cancelled action ran")),
            None::<()>
        );
        requests.cancel("active");
        assert_eq!(requests.dispatch("next", cancelled), Some(false));
        assert!(requests.0.lock().unwrap().is_empty());
    }

    #[test]
    fn stop_cancels_outstanding_work_before_dispatching_stop() {
        let requests = Requests::default();
        requests.register("read".into());
        requests.register("act".into());
        requests
            .dispatch("read", || {
                std::thread::scope(|scope| {
                    scope.spawn(|| requests.cancel_all());
                });
                assert!(cancelled());
            })
            .unwrap();
        requests.register("stop".into());
        assert_eq!(requests.dispatch("act", || ()), None);
        assert_eq!(requests.dispatch("stop", cancelled), Some(false));
    }
}
