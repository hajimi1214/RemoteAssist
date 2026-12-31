use serde::Deserialize;
#[cfg(windows)]
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
#[cfg(windows)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};
use thiserror::Error;
use uuid::Uuid;
#[cfg(windows)]
mod desktop_capture;
mod system_audio;

#[cfg(all(feature = "lan-test", not(debug_assertions)))]
compile_error!("the lan-test feature must only be used in a debug build");

const MAX_EVENT_AGE_MS: u64 = 30_000;
const MAX_SHARED_DISPLAY_SLOTS: usize = 2;
const MAX_EVENTS_PER_SECOND: usize = 120;
const INPUT_LEASE: Duration = Duration::from_secs(8);
const INITIAL_INPUT_LEASE: Duration = Duration::from_secs(30);
const AUTH_CREDENTIAL_TARGET: &str = "com.remoteassist.desktop.auth";
const MAX_STORED_AUTH_BYTES: usize = 5_000;
const DEVICE_FINGERPRINT_FILE: &str = "device-fingerprint";

#[cfg(windows)]
fn is_private_lan_ipv4(host: Option<&str>) -> bool {
    let Some(host) = host else { return false };
    let Ok(address) = host.parse::<std::net::Ipv4Addr>() else {
        return false;
    };
    let octets = address.octets();
    octets[0] == 10
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fingerprint_test_directory() -> std::path::PathBuf {
        std::env::temp_dir().join(format!("remoteassist-device-id-test-{}", Uuid::new_v4()))
    }

    #[test]
    fn device_fingerprint_imports_existing_browser_identity_and_reuses_it() {
        let directory = fingerprint_test_directory();
        let existing = Uuid::new_v4().to_string();

        let first = load_or_create_device_fingerprint(&directory, Some(&existing)).unwrap();
        let second = load_or_create_device_fingerprint(&directory, None).unwrap();

        assert_eq!(first, existing);
        assert_eq!(second, existing);
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn device_fingerprint_keeps_persisted_identity_over_later_browser_value() {
        let directory = fingerprint_test_directory();
        let original = load_or_create_device_fingerprint(&directory, None).unwrap();
        let different = Uuid::new_v4().to_string();

        let result = load_or_create_device_fingerprint(&directory, Some(&different)).unwrap();

        assert_eq!(result, original);
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn concurrent_device_fingerprint_creation_publishes_one_complete_identity() {
        let directory = fingerprint_test_directory();
        let workers = (0..16)
            .map(|_| {
                let directory = directory.clone();
                std::thread::spawn(move || {
                    let candidate = Uuid::new_v4().to_string();
                    load_or_create_device_fingerprint(&directory, Some(&candidate)).unwrap()
                })
            })
            .collect::<Vec<_>>();
        let results = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect::<Vec<_>>();

        assert!(results.iter().all(|value| value == &results[0]));
        assert!(valid_device_fingerprint(&results[0]));
        assert_eq!(
            fs::read_to_string(directory.join(DEVICE_FINGERPRINT_FILE)).unwrap(),
            results[0]
        );
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn corrupt_device_fingerprint_fails_closed_without_replacement() {
        let directory = fingerprint_test_directory();
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join(DEVICE_FINGERPRINT_FILE);
        fs::write(&path, "not-a-uuid").unwrap();
        let candidate = Uuid::new_v4().to_string();

        assert_eq!(
            load_or_create_device_fingerprint(&directory, Some(&candidate)),
            Err("device_identity_storage_unavailable".to_string())
        );
        assert_eq!(fs::read_to_string(path).unwrap(), "not-a-uuid");
        let _ = fs::remove_dir_all(directory);
    }

    #[cfg(windows)]
    struct FailingReleaseAdapter;

    #[cfg(windows)]
    impl InputAdapter for FailingReleaseAdapter {
        fn send(&self, _event: &InputEvent) -> Result<(), InputError> {
            Err(InputError::PlatformNotSupported)
        }

        fn release(&self, _key: Option<u16>, _button: Option<i64>) -> Result<(), InputError> {
            Err(InputError::SendInputFailed)
        }
    }

    #[cfg(windows)]
    struct SuccessfulReleaseAdapter;

    #[cfg(windows)]
    impl InputAdapter for SuccessfulReleaseAdapter {
        fn send(&self, _event: &InputEvent) -> Result<(), InputError> {
            Err(InputError::PlatformNotSupported)
        }

        fn release(&self, _key: Option<u16>, _button: Option<i64>) -> Result<(), InputError> {
            Ok(())
        }
    }

    #[cfg(windows)]
    #[test]
    fn lan_test_http_host_is_limited_to_private_ipv4() {
        assert!(is_private_lan_ipv4(Some("192.168.0.100")));
        assert!(is_private_lan_ipv4(Some("10.0.0.1")));
        assert!(is_private_lan_ipv4(Some("172.31.255.254")));
        assert!(!is_private_lan_ipv4(Some("127.0.0.1")));
        assert!(!is_private_lan_ipv4(Some("172.32.0.1")));
        assert!(!is_private_lan_ipv4(Some("192.169.0.1")));
        assert!(!is_private_lan_ipv4(Some("remote.example")));
        assert!(!is_private_lan_ipv4(None));
    }

    #[cfg(windows)]
    #[test]
    fn capture_approval_rejects_redirects_without_forwarding_bearer_auth() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::{TcpListener, TcpStream};
        use std::thread;
        use std::time::Instant;

        struct Request {
            line: String,
            authorization: Option<String>,
            body: Vec<u8>,
        }

        fn read_request(stream: TcpStream) -> std::io::Result<Request> {
            let mut reader = BufReader::new(stream);
            reader
                .get_ref()
                .set_read_timeout(Some(Duration::from_secs(2)))?;

            let mut line = String::new();
            reader.read_line(&mut line)?;
            let request_line = line.trim_end().to_string();
            let mut authorization = None;
            let mut content_length = 0;
            loop {
                line.clear();
                reader.read_line(&mut line)?;
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("authorization") {
                        authorization = Some(value.trim().to_string());
                    }
                    if name.eq_ignore_ascii_case("content-length") {
                        content_length = value.trim().parse::<usize>().unwrap_or(0);
                    }
                }
            }

            let mut body = vec![0; content_length];
            reader.read_exact(&mut body)?;
            Ok(Request {
                line: request_line,
                authorization,
                body,
            })
        }

        fn respond_redirect(mut stream: TcpStream, status: u16, target: &str) {
            write!(
                stream,
                "HTTP/1.1 {status} Redirect\r\nLocation: {target}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            stream.flush().unwrap();
        }

        fn serve_source(
            listener: TcpListener,
            status: u16,
            target: String,
        ) -> thread::JoinHandle<std::io::Result<Vec<Request>>> {
            thread::spawn(move || {
                listener.set_nonblocking(true)?;
                let deadline = Instant::now() + Duration::from_secs(2);
                let mut requests = Vec::new();
                while requests.is_empty() && Instant::now() < deadline {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            requests.push(read_request(stream.try_clone()?)?);
                            respond_redirect(stream, status, &target);
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => return Err(error),
                    }
                }
                if requests.is_empty() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "source request was not received",
                    ));
                }

                let observation_deadline = Instant::now() + Duration::from_millis(200);
                while Instant::now() < observation_deadline {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            requests.push(read_request(stream.try_clone()?)?);
                            respond_redirect(stream, status, &target);
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => return Err(error),
                    }
                }
                Ok(requests)
            })
        }

        fn watch_target(
            listener: TcpListener,
        ) -> thread::JoinHandle<std::io::Result<Option<Request>>> {
            thread::spawn(move || {
                listener.set_nonblocking(true)?;
                let deadline = Instant::now() + Duration::from_millis(500);
                while Instant::now() < deadline {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let request = read_request(stream.try_clone()?)?;
                            let mut stream = stream;
                            stream.write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                            )?;
                            stream.flush()?;
                            return Ok(Some(request));
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => return Err(error),
                    }
                }
                Ok(None)
            })
        }

        for status in [307, 308] {
            let source_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let source_address = source_listener.local_addr().unwrap();
            let target_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let target_address = target_listener.local_addr().unwrap();
            let target_url = format!("http://{target_address}/collect");
            let source_url =
                reqwest::Url::parse(&format!("http://{source_address}/approve")).unwrap();
            let body = serde_json::json!({"testMarker": "redirect-policy-regression"});
            let token = Uuid::new_v4().to_string();
            let source = serve_source(source_listener, status, target_url);
            let target = watch_target(target_listener);
            let client = capture_approval_client(true).unwrap();

            let result = tauri::async_runtime::block_on(send_capture_approval(
                &client,
                source_url,
                &body,
                Some(&token),
            ));
            assert!(
                matches!(result, Err(ref error) if error == "capture_approval_denied"),
                "status {status} should be rejected by production status handling"
            );

            let source_requests = source.join().unwrap().unwrap();
            let target_request = target.join().unwrap().unwrap();
            assert_eq!(
                source_requests.len(),
                1,
                "source should receive one request"
            );
            assert_eq!(source_requests[0].line, "POST /approve HTTP/1.1");
            assert_eq!(
                source_requests[0].authorization.as_deref(),
                Some(format!("Bearer {token}").as_str())
            );
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&source_requests[0].body).unwrap(),
                body
            );
            assert!(
                target_request.is_none(),
                "redirect target must receive no request"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn deleting_missing_credential_is_success_but_other_errors_are_reported() {
        use windows::core::{Error, HRESULT};
        use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_NOT_FOUND};

        let missing = Error::from_hresult(HRESULT::from_win32(ERROR_NOT_FOUND.0));
        let denied = Error::from_hresult(HRESULT::from_win32(ERROR_ACCESS_DENIED.0));

        assert_eq!(normalize_credential_delete_result(Ok(())), Ok(()));
        assert_eq!(normalize_credential_delete_result(Err(missing)), Ok(()));
        assert_eq!(
            normalize_credential_delete_result(Err(denied)),
            Err("credential_store_delete_failed".to_string())
        );
    }

    #[cfg(windows)]
    #[test]
    fn stored_auth_delete_reports_injected_native_failure_for_the_requested_target() {
        use windows::core::{Error, HRESULT};
        use windows::Win32::Foundation::ERROR_ACCESS_DENIED;

        let target = format!("com.remoteassist.test.{}", Uuid::new_v4());
        let denied = Error::from_hresult(HRESULT::from_win32(ERROR_ACCESS_DENIED.0));
        let mut called_target = None;

        let result = delete_credential_with(&target, |requested_target| {
            called_target = Some(requested_target.to_string());
            Err(denied)
        });

        assert_eq!(called_target.as_deref(), Some(target.as_str()));
        assert_eq!(result, Err("credential_store_delete_failed".to_string()));
    }

    #[cfg(windows)]
    #[test]
    fn stored_auth_read_distinguishes_missing_credentials_from_native_failures() {
        use windows::core::{Error, HRESULT};
        use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_NOT_FOUND};

        let missing = Error::from_hresult(HRESULT::from_win32(ERROR_NOT_FOUND.0));
        let denied = Error::from_hresult(HRESULT::from_win32(ERROR_ACCESS_DENIED.0));

        assert_eq!(normalize_credential_read_result(Ok(())), Ok(true));
        assert_eq!(normalize_credential_read_result(Err(missing)), Ok(false));
        assert_eq!(
            normalize_credential_read_result(Err(denied)),
            Err("credential_store_read_failed".to_string())
        );
    }

    #[cfg(windows)]
    #[test]
    fn stored_auth_blob_rejects_null_empty_and_oversized_native_values() {
        assert_eq!(
            decode_stored_auth_blob(std::ptr::null(), 0),
            Err("stored_auth_invalid_encoding".to_string())
        );
        assert_eq!(
            decode_stored_auth_blob(std::ptr::null(), 1),
            Err("stored_auth_invalid_encoding".to_string())
        );
        assert_eq!(
            decode_stored_auth_blob(b"x".as_ptr(), 0),
            Err("stored_auth_invalid_encoding".to_string())
        );

        let oversized = vec![b'x'; MAX_STORED_AUTH_BYTES + 1];
        assert_eq!(
            decode_stored_auth_blob(oversized.as_ptr(), oversized.len() as u32),
            Err("stored_auth_invalid_encoding".to_string())
        );
    }

    #[cfg(windows)]
    #[test]
    fn stored_auth_blob_decodes_valid_utf8_and_rejects_invalid_utf8() {
        let valid = br#"{"accessToken":"test"}"#;
        assert_eq!(
            decode_stored_auth_blob(valid.as_ptr(), valid.len() as u32),
            Ok(String::from_utf8(valid.to_vec()).unwrap())
        );

        let invalid = [0xff, 0xfe];
        assert_eq!(
            decode_stored_auth_blob(invalid.as_ptr(), invalid.len() as u32),
            Err("stored_auth_invalid_encoding".to_string())
        );
    }

    #[cfg(windows)]
    struct NativeTestCredential {
        target: String,
    }

    #[cfg(windows)]
    impl NativeTestCredential {
        fn new() -> Self {
            // The guard owns only a fresh synthetic target, never the app's entry.
            let target = format!("com.remoteassist.test.native-roundtrip.{}", Uuid::new_v4());
            assert_ne!(target, AUTH_CREDENTIAL_TARGET);
            let existing = read_stored_auth_for_target(&target)
                .expect("native test target must be readable before use");
            assert!(existing.is_none(), "native test target must start absent");
            Self { target }
        }
    }

    #[cfg(windows)]
    impl Drop for NativeTestCredential {
        fn drop(&mut self) {
            // Best effort during unwinding; the success path asserts cleanup.
            let _ = delete_stored_auth_for_target(&self.target);
        }
    }

    #[cfg(windows)]
    #[test]
    fn stored_auth_native_round_trip_uses_an_isolated_target() {
        let credential = NativeTestCredential::new();
        let first = "RemoteAssist synthetic first value — 合成 🦀";
        let replacement = "RemoteAssist synthetic replacement — 更新";

        write_stored_auth_for_target(&credential.target, first.to_string())
            .expect("native synthetic credential write must succeed");
        let loaded = read_stored_auth_for_target(&credential.target)
            .expect("native synthetic credential read must succeed");
        // Boolean assertions keep even synthetic blob contents out of failures.
        assert!(loaded.as_deref() == Some(first), "native read must match");

        write_stored_auth_for_target(&credential.target, replacement.to_string())
            .expect("native synthetic credential replacement must succeed");
        let loaded = read_stored_auth_for_target(&credential.target)
            .expect("native synthetic replacement read must succeed");
        assert!(
            loaded.as_deref() == Some(replacement),
            "native replacement must match"
        );

        assert_eq!(
            write_stored_auth_for_target(&credential.target, "x".repeat(MAX_STORED_AUTH_BYTES + 1)),
            Err("stored_auth_too_large".to_string())
        );
        let loaded = read_stored_auth_for_target(&credential.target)
            .expect("oversized write rejection must preserve readable state");
        assert!(
            loaded.as_deref() == Some(replacement),
            "oversized write must preserve the previous value"
        );

        delete_stored_auth_for_target(&credential.target)
            .expect("native synthetic credential deletion must succeed");
        assert!(read_stored_auth_for_target(&credential.target)
            .expect("deleted native synthetic credential must remain readable")
            .is_none());
        delete_stored_auth_for_target(&credential.target)
            .expect("repeated native synthetic credential deletion must succeed");
    }

    #[cfg(windows)]
    #[test]
    fn stored_auth_native_test_guard_cleans_up_during_unwind() {
        let credential = NativeTestCredential::new();
        let target = credential.target.clone();
        write_stored_auth_for_target(&target, "RemoteAssist synthetic cleanup probe".to_string())
            .expect("native cleanup probe setup must succeed");

        let failure = std::panic::catch_unwind(move || {
            let _credential = credential;
            panic!("synthetic native credential cleanup probe");
        });
        assert!(failure.is_err(), "cleanup probe must exercise unwinding");
        assert!(read_stored_auth_for_target(&target)
            .expect("unwound native test target must remain readable")
            .is_none());
    }

    fn event(token: &str, ts: u64) -> InputEvent {
        InputEvent {
            event_type: InputType::KeyDown,
            session_token: token.to_string(),
            ts,
            payload: serde_json::json!({"key":"a", "code":"KeyA"}),
        }
    }

    #[test]
    fn expiry_revokes_input_without_a_network_notification() {
        let mut permission = PermissionAdapter {
            authorized: true,
            session_token: Some("session-token".into()),
            expires_at_ms: Some(2000),
            lease_deadline: Some(Instant::now() + INPUT_LEASE),
            ..Default::default()
        };
        assert!(
            validate_adapter_permission(&event("session-token", 1999), &mut permission, 1999)
                .is_ok()
        );
        assert!(matches!(
            validate_adapter_permission(&event("session-token", 2000), &mut permission, 2000),
            Err(InputError::NotAuthorized)
        ));
        assert!(!permission.authorized);
        assert!(permission.session_token.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn capture_approval_expiry_accepts_rfc3339_with_an_eight_hour_bound() {
        assert_eq!(capture_expiry_millis("1970-01-01T00:00:01Z", 0), Ok(1_000));
        assert_eq!(
            capture_expiry_millis("1970-01-01T00:00:00.000500Z", 0),
            Err("invalid_expiry")
        );
        assert_eq!(
            capture_expiry_millis("1970-01-01T08:00:00Z", 0),
            Ok(28_800_000)
        );
        assert_eq!(
            capture_expiry_millis("1970-01-01T08:00:00.001Z", 0),
            Err("invalid_expiry")
        );
        assert_eq!(
            capture_expiry_millis("1969-12-31T23:59:59Z", 0),
            Err("invalid_expiry")
        );
        assert_eq!(
            capture_expiry_millis("not-a-date", 0),
            Err("invalid_expiry")
        );
    }

    #[test]
    fn only_currently_pressed_remote_inputs_are_tracked() {
        let mut permission = PermissionAdapter::default();
        let mut input = event("token", 1000);
        input.event_type = InputType::KeyDown;
        track_pressed(&input, &mut permission);
        track_pressed(&input, &mut permission);
        assert_eq!(permission.pressed_keys.len(), 1);
        input.event_type = InputType::KeyUp;
        track_pressed(&input, &mut permission);
        assert!(permission.pressed_keys.is_empty());
        input.event_type = InputType::MouseDown;
        input.payload = serde_json::json!({"button": 0, "x": 0.5, "y": 0.5});
        track_pressed(&input, &mut permission);
        assert!(permission.pressed_buttons.contains(&0));
        input.event_type = InputType::MouseUp;
        track_pressed(&input, &mut permission);
        assert!(permission.pressed_buttons.is_empty());
    }

    #[test]
    fn relative_game_mouse_delta_is_bounded_and_button_edges_keep_legacy_payload_shape() {
        assert_eq!(
            relative_mouse_delta(&serde_json::json!({"dx":-180,"dy":72})).unwrap(),
            (-180, 72)
        );
        for payload in [
            serde_json::json!({"dx":1025,"dy":0}),
            serde_json::json!({"dx":1.5,"dy":0}),
            serde_json::json!({"dx":0}),
        ] {
            assert!(matches!(
                relative_mouse_delta(&payload),
                Err(InputError::InvalidPayload)
            ));
        }
        let mut down = event("session", 1000);
        down.event_type = InputType::MouseDown;
        down.payload = serde_json::json!({"button":0,"relative":true});
        let mut permission = PermissionAdapter {
            authorized: true,
            session_token: Some("session".into()),
            expires_at_ms: Some(2000),
            lease_deadline: Some(Instant::now() + INPUT_LEASE),
            ..Default::default()
        };
        assert!(validate_adapter_permission(&down, &mut permission, 1000).is_ok());
        track_pressed(&down, &mut permission);
        assert!(permission.pressed_buttons.contains(&0));
    }

    #[test]
    fn unicode_text_is_bounded_and_still_requires_live_authorization() {
        assert_eq!(
            text_input_units(&serde_json::json!({"text":"中文🙂"}))
                .unwrap()
                .len(),
            4
        );
        for text in [
            "".to_string(),
            "a".repeat(129),
            "bad\0text".into(),
            "\u{1b}".into(),
        ] {
            assert!(text_input_units(&serde_json::json!({"text":text})).is_err());
        }
        let mut permission = PermissionAdapter::default();
        let mut input = event("token", 1000);
        input.event_type = InputType::TextInput;
        input.payload = serde_json::json!({"text":"中文"});
        assert!(matches!(
            validate_adapter_permission(&input, &mut permission, 1000),
            Err(InputError::NotAuthorized)
        ));
    }

    #[test]
    fn wheel_delta_preserves_both_directions() {
        assert_eq!(wheel_delta(120.0) as i32, -120);
        assert_eq!(wheel_delta(-120.0) as i32, 120);
        assert_eq!(wheel_delta(600.0) as i32, -600);
        assert_eq!(wheel_delta(-600.0) as i32, 600);
        assert_eq!(wheel_delta(5000.0) as i32, -4096);
        assert_eq!(wheel_delta(-5000.0) as i32, 4096);
    }

    #[test]
    fn rejects_wrong_token_and_rate_excess() {
        let mut permission = PermissionAdapter {
            authorized: true,
            session_token: Some("session-token".into()),
            expires_at_ms: Some(10000),
            lease_deadline: Some(Instant::now() + INPUT_LEASE),
            ..Default::default()
        };
        assert!(matches!(
            validate_adapter_permission(&event("other-token", 1000), &mut permission, 1000),
            Err(InputError::InvalidSessionToken)
        ));
        for _ in 0..MAX_EVENTS_PER_SECOND {
            assert!(validate_adapter_permission(
                &event("session-token", 1000),
                &mut permission,
                1000
            )
            .is_ok());
        }
        assert!(matches!(
            validate_adapter_permission(&event("session-token", 1000), &mut permission, 1000),
            Err(InputError::RateLimited)
        ));
        let mut release = event("session-token", 1000);
        release.event_type = InputType::KeyUp;
        assert!(validate_adapter_permission(&release, &mut permission, 1000).is_ok());
    }

    #[test]
    fn missing_peer_heartbeat_revokes_even_before_session_expiry() {
        let mut permission = PermissionAdapter {
            authorized: true,
            session_token: Some("session-token".into()),
            expires_at_ms: Some(100_000),
            lease_deadline: Some(Instant::now() - Duration::from_secs(1)),
            ..Default::default()
        };
        assert!(matches!(
            validate_adapter_permission(&event("session-token", 1000), &mut permission, 1000),
            Err(InputError::NotAuthorized)
        ));
        assert!(!permission.authorized);
        assert!(permission.session_token.is_none());
        assert!(permission.lease_deadline.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn stale_capture_cleanup_cannot_cancel_a_new_request() {
        let state = Arc::new(Mutex::new(DirectCaptureState::default()));
        state.lock().unwrap().request_id = Some("old-request".into());
        let pending = PendingCaptureGuard {
            state: state.clone(),
            request_id: "old-request".into(),
        };
        assert!(state.lock().unwrap().clear_request("old-request"));
        state.lock().unwrap().request_id = Some("new-request".into());
        drop(pending);
        assert_eq!(
            state.lock().unwrap().request_id.as_deref(),
            Some("new-request")
        );
        assert!(!state.lock().unwrap().clear_request("old-request"));
        assert!(state.lock().unwrap().clear_request("new-request"));
    }

    #[cfg(windows)]
    #[test]
    fn poisoned_capture_clear_still_releases_resources_and_revokes_permission() {
        let capture = Arc::new(Mutex::new(DirectCaptureState {
            request_id: Some("poisoned-clear-request".into()),
            ..Default::default()
        }));
        let poisoned_state = capture.clone();
        assert!(std::thread::spawn(move || {
            let _capture = poisoned_state.lock().unwrap();
            panic!("inject capture-state mutex poison");
        })
        .join()
        .is_err());

        let permission = Mutex::new(PermissionAdapter {
            authorized: true,
            session_token: Some("active-session-token".into()),
            expires_at_ms: Some(20_000),
            lease_deadline: Some(Instant::now() + INPUT_LEASE),
            recent_events: vec![1_000],
            pressed_keys: BTreeSet::from([65]),
            pressed_buttons: BTreeSet::from([0]),
        });
        let result = clear_input_authorization_state(
            || clear_capture_state(&capture),
            &permission,
            &SuccessfulReleaseAdapter,
        );

        assert!(matches!(result, Err(InputError::CaptureUnavailable)));
        {
            let capture = capture.lock().unwrap();
            assert!(capture.request_id.is_none());
            assert!(capture.active.is_none());
            assert_ne!(capture.generation, 0);
        }
        assert!(clear_capture_state(&capture).is_ok());

        let permission = permission.lock().unwrap();
        assert!(!permission.authorized);
        assert!(permission.session_token.is_none());
        assert!(permission.expires_at_ms.is_none());
        assert!(permission.lease_deadline.is_none());
        assert!(permission.recent_events.is_empty());
        assert!(permission.pressed_keys.is_empty());
        assert!(permission.pressed_buttons.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn poisoned_permission_clear_still_revokes_authorization_and_returns_error() {
        let capture = Mutex::new(DirectCaptureState::default());
        let permission = Arc::new(Mutex::new(PermissionAdapter {
            authorized: true,
            session_token: Some("active-session-token".into()),
            expires_at_ms: Some(20_000),
            lease_deadline: Some(Instant::now() + INPUT_LEASE),
            recent_events: vec![1_000],
            ..Default::default()
        }));
        let poisoned_permission = permission.clone();
        assert!(std::thread::spawn(move || {
            let _permission = poisoned_permission.lock().unwrap();
            panic!("inject permission-state mutex poison");
        })
        .join()
        .is_err());

        let result = clear_input_authorization_state(
            || clear_capture_state(&capture),
            &permission,
            &SuccessfulReleaseAdapter,
        );

        assert!(matches!(result, Err(InputError::PermissionUnavailable)));
        {
            let permission = permission.lock().unwrap();
            assert!(!permission.authorized);
            assert!(permission.session_token.is_none());
            assert!(permission.expires_at_ms.is_none());
            assert!(permission.lease_deadline.is_none());
            assert!(permission.recent_events.is_empty());
        }
        assert!(clear_input_authorization_state(
            || clear_capture_state(&capture),
            &permission,
            &SuccessfulReleaseAdapter,
        )
        .is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn failed_input_release_during_capture_clear_still_revokes_authorization() {
        let mut capture = DirectCaptureState {
            request_id: Some("failed-clear-request".into()),
            ..Default::default()
        };
        let previous_generation = capture.generation;
        let mut permission = PermissionAdapter {
            authorized: true,
            session_token: Some("active-session-token".into()),
            expires_at_ms: Some(20_000),
            lease_deadline: Some(Instant::now() + INPUT_LEASE),
            recent_events: vec![1_000],
            pressed_keys: BTreeSet::from([65]),
            pressed_buttons: BTreeSet::from([0]),
        };

        let result = clear_direct_capture_request(
            &mut capture,
            &mut permission,
            "failed-clear-request",
            &FailingReleaseAdapter,
        );

        assert!(matches!(result, Err(InputError::SendInputFailed)));
        assert!(capture.request_id.is_none());
        assert!(capture.active.is_none());
        assert_ne!(capture.generation, previous_generation);
        assert!(!permission.authorized);
        assert!(permission.session_token.is_none());
        assert!(permission.expires_at_ms.is_none());
        assert!(permission.lease_deadline.is_none());
        assert!(permission.recent_events.is_empty());
        assert_eq!(permission.pressed_keys, BTreeSet::from([65]));
        assert_eq!(permission.pressed_buttons, BTreeSet::from([0]));

        let retry = clear_direct_capture_request(
            &mut capture,
            &mut permission,
            "failed-clear-request",
            &SuccessfulReleaseAdapter,
        );

        assert!(retry.is_ok());
        assert!(permission.pressed_keys.is_empty());
        assert!(permission.pressed_buttons.is_empty());
        assert!(!permission.authorized);
        assert!(permission.session_token.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn stale_capture_cleanup_does_not_release_inputs_from_a_new_request() {
        let mut capture = DirectCaptureState {
            request_id: Some("new-request".into()),
            ..Default::default()
        };
        let mut permission = PermissionAdapter {
            authorized: true,
            session_token: Some("new-session-token".into()),
            expires_at_ms: Some(20_000),
            lease_deadline: Some(Instant::now() + INPUT_LEASE),
            pressed_keys: BTreeSet::from([66]),
            ..Default::default()
        };

        let result = clear_direct_capture_request(
            &mut capture,
            &mut permission,
            "old-request",
            &FailingReleaseAdapter,
        );

        assert!(result.is_ok());
        assert_eq!(capture.request_id.as_deref(), Some("new-request"));
        assert!(permission.authorized);
        assert_eq!(
            permission.session_token.as_deref(),
            Some("new-session-token")
        );
        assert_eq!(permission.pressed_keys, BTreeSet::from([66]));
    }

    #[cfg(windows)]
    #[test]
    fn failed_capture_start_releases_pending_reservation() {
        let state = Arc::new(Mutex::new(DirectCaptureState::default()));
        state.lock().unwrap().request_id = Some("failed-request".into());
        let generation = state.lock().unwrap().generation;
        {
            let _pending = PendingCaptureGuard {
                state: state.clone(),
                request_id: "failed-request".into(),
            };
        }
        let state = state.lock().unwrap();
        assert!(state.request_id.is_none());
        assert!(state.active.is_none());
        assert_ne!(state.generation, generation);
    }
}

#[derive(Default)]
struct AppState {
    permission: Arc<Mutex<PermissionAdapter>>,
    system_audio: system_audio::SystemAudioCaptureManager,
    #[cfg(windows)]
    capture: Arc<Mutex<DirectCaptureState>>,
    #[cfg(windows)]
    capture_starting: AtomicBool,
    #[cfg(windows)]
    capture_pulling: AtomicBool,
}

#[tauri::command]
fn start_system_audio_capture(
    on_audio: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state.system_audio.start(on_audio).map_err(str::to_string)
}

#[tauri::command]
fn stop_system_audio_capture(capture_id: String, state: State<'_, AppState>) -> Result<(), String> {
    state.system_audio.stop(&capture_id).map_err(str::to_string)
}
#[cfg(windows)]
#[derive(Default)]
struct DirectCaptureState {
    generation: u64,
    request_id: Option<String>,
    active: Option<(String, desktop_capture::Capture)>,
    shared_displays: BTreeMap<String, SharedDisplayCapture>,
}
#[cfg(windows)]
struct SharedDisplayCapture {
    display_id: String,
    display_epoch: u32,
    capture: desktop_capture::Capture,
    pulling: Arc<AtomicBool>,
}
#[cfg(windows)]
impl DirectCaptureState {
    fn clear(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.request_id = None;
        self.active = None;
        self.shared_displays.clear();
    }
    fn clear_request(&mut self, request_id: &str) -> bool {
        if self.request_id.as_deref() != Some(request_id) {
            return false;
        }
        self.clear();
        true
    }
}
#[cfg(windows)]
fn clear_direct_capture_request(
    capture: &mut DirectCaptureState,
    permission: &mut PermissionAdapter,
    request_id: &str,
    adapter: &impl InputAdapter,
) -> Result<(), InputError> {
    if capture.clear_request(request_id) {
        revoke_permission_with_adapter(permission, adapter)?;
        return Ok(());
    }

    if capture.request_id.is_some()
        || capture.active.is_some()
        || permission.authorized
        || permission.session_token.is_some()
    {
        return Ok(());
    }

    release_pressed_with_adapter(permission, adapter)
}
#[cfg(windows)]
struct PendingCaptureGuard {
    state: Arc<Mutex<DirectCaptureState>>,
    request_id: String,
}
#[cfg(windows)]
impl Drop for PendingCaptureGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = self.state.lock() {
            if state.request_id.as_deref() == Some(&self.request_id) && state.active.is_none() {
                state.clear();
            }
        }
    }
}
#[cfg(windows)]
struct FlightGuard<'a>(&'a AtomicBool);
#[cfg(windows)]
impl Drop for FlightGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[derive(Default)]
struct PermissionAdapter {
    authorized: bool,
    session_token: Option<String>,
    expires_at_ms: Option<u64>,
    lease_deadline: Option<Instant>,
    recent_events: Vec<u64>,
    pressed_keys: BTreeSet<u16>,
    pressed_buttons: BTreeSet<i64>,
}

trait InputAdapter {
    fn send(&self, event: &InputEvent) -> Result<(), InputError>;
    fn release(&self, key: Option<u16>, button: Option<i64>) -> Result<(), InputError>;
}

trait CaptureAdapter {
    fn stop_capture(&self);
}

trait SessionIndicator {
    fn set_status(&self, _status: &str);
}

trait DisplayInfoAdapter {
    fn normalize_point(&self, x: f64, y: f64) -> (i32, i32);
}

struct NoopCaptureAdapter;
struct NoopSessionIndicator;
#[derive(Clone, Copy, Debug)]
struct DisplayCoordinateAdapter {
    display_left: i32,
    display_top: i32,
    display_width: u32,
    display_height: u32,
    virtual_left: i32,
    virtual_top: i32,
    virtual_width: u32,
    virtual_height: u32,
}

impl Default for DisplayCoordinateAdapter {
    fn default() -> Self {
        Self {
            display_left: 0,
            display_top: 0,
            display_width: 1,
            display_height: 1,
            virtual_left: 0,
            virtual_top: 0,
            virtual_width: 1,
            virtual_height: 1,
        }
    }
}

impl CaptureAdapter for NoopCaptureAdapter {
    fn stop_capture(&self) {}
}

impl SessionIndicator for NoopSessionIndicator {
    fn set_status(&self, _status: &str) {}
}

impl DisplayInfoAdapter for DisplayCoordinateAdapter {
    fn normalize_point(&self, x: f64, y: f64) -> (i32, i32) {
        (
            normalize_virtual_axis(
                x,
                self.display_left,
                self.display_width,
                self.virtual_left,
                self.virtual_width,
            ),
            normalize_virtual_axis(
                y,
                self.display_top,
                self.display_height,
                self.virtual_top,
                self.virtual_height,
            ),
        )
    }
}

fn normalize_virtual_axis(
    normalized: f64,
    display_origin: i32,
    display_size: u32,
    virtual_origin: i32,
    virtual_size: u32,
) -> i32 {
    let display_span = display_size.max(1);
    let virtual_span = virtual_size.max(1);
    let display_position = f64::from(display_origin)
        + normalized.clamp(0.0, 1.0) * f64::from(display_span.saturating_sub(1));
    let virtual_position = (display_position - f64::from(virtual_origin))
        .clamp(0.0, f64::from(virtual_span.saturating_sub(1)));
    let virtual_range = f64::from(virtual_span.saturating_sub(1).max(1));
    (virtual_position * 65_535.0 / virtual_range)
        .round()
        .clamp(0.0, 65_535.0) as i32
}

#[cfg(test)]
mod display_coordinate_tests {
    use super::*;

    #[test]
    fn selected_monitor_coordinates_map_through_negative_virtual_desktop_origin() {
        let display = DisplayCoordinateAdapter {
            display_left: -1_920,
            display_top: 0,
            display_width: 1_920,
            display_height: 1_080,
            virtual_left: -1_920,
            virtual_top: 0,
            virtual_width: 3_840,
            virtual_height: 1_080,
        };

        let top_left = display.normalize_point(0.0, 0.0);
        let bottom_right = display.normalize_point(1.0, 1.0);
        let clamped = display.normalize_point(2.0, -1.0);

        assert_eq!(top_left, (0, 0));
        assert!((32_750..32_780).contains(&bottom_right.0));
        assert_eq!(bottom_right.1, 65_535);
        assert_eq!(clamped, (bottom_right.0, top_left.1));
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
enum InputType {
    MouseMove,
    MouseRelative,
    MouseDown,
    MouseUp,
    MouseWheel,
    KeyDown,
    KeyUp,
    TextInput,
}

#[derive(Debug, Deserialize)]
struct InputEvent {
    #[serde(rename = "type")]
    event_type: InputType,
    #[serde(rename = "sessionToken")]
    session_token: String,
    ts: u64,
    payload: serde_json::Value,
}

#[derive(Debug, Error)]
enum InputError {
    #[error("input_not_authorized")]
    NotAuthorized,
    #[error("stale_display_epoch")]
    StaleDisplayEpoch,
    #[error("invalid_session_token")]
    InvalidSessionToken,
    #[error("invalid_timestamp")]
    InvalidTimestamp,
    #[error("input_rate_limited")]
    RateLimited,
    #[error("invalid_payload")]
    InvalidPayload,
    #[cfg_attr(windows, allow(dead_code))]
    #[error("platform_not_supported")]
    PlatformNotSupported,
    #[error("capture_unavailable")]
    CaptureUnavailable,
    #[error("permission_unavailable")]
    PermissionUnavailable,
    #[error("send_input_failed")]
    SendInputFailed,
}

impl serde::Serialize for InputError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

#[tauri::command]
fn clear_input_authorization(state: State<'_, AppState>) -> Result<(), InputError> {
    #[cfg(windows)]
    let clear_capture = || clear_capture_state(&state.capture);
    #[cfg(not(windows))]
    let clear_capture = || Ok(());

    let adapter = platform_input_adapter();
    clear_input_authorization_state(clear_capture, &state.permission, &adapter)?;
    NoopCaptureAdapter.stop_capture();
    NoopSessionIndicator.set_status("disconnected");
    Ok(())
}

fn clear_input_authorization_state(
    clear_capture: impl FnOnce() -> Result<(), InputError>,
    permission: &Mutex<PermissionAdapter>,
    adapter: &impl InputAdapter,
) -> Result<(), InputError> {
    let capture_result = clear_capture();
    let permission_result = match permission.lock() {
        Ok(mut permission) => revoke_permission_with_adapter(&mut permission, adapter),
        Err(poisoned) => {
            let mut recovered_permission = poisoned.into_inner();
            let _ = revoke_permission_with_adapter(&mut recovered_permission, adapter);
            drop(recovered_permission);
            permission.clear_poison();
            Err(InputError::PermissionUnavailable)
        }
    };

    capture_result.and(permission_result)
}

#[cfg(windows)]
fn clear_capture_state(capture: &Mutex<DirectCaptureState>) -> Result<(), InputError> {
    match capture.lock() {
        Ok(mut capture) => {
            capture.clear();
            Ok(())
        }
        Err(poisoned) => {
            poisoned.into_inner().clear();
            capture.clear_poison();
            Err(InputError::CaptureUnavailable)
        }
    }
}

#[derive(serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptureApproval {
    id: String,
    controller_token: String,
    state: String,
    expires_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    host_device_id: Option<String>,
}

#[cfg(windows)]
fn capture_approval_client(no_proxy: bool) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none());
    // Local development credentials must never traverse an environment proxy.
    let builder = if no_proxy {
        builder.no_proxy()
    } else {
        builder
    };
    builder
        .build()
        .map_err(|_| "service_unavailable".to_string())
}

#[cfg(windows)]
async fn send_capture_approval(
    client: &reqwest::Client,
    url: reqwest::Url,
    body: &serde_json::Value,
    access_token: Option<&str>,
) -> Result<reqwest::Response, String> {
    let mut request = client.post(url).json(body);
    if let Some(token) = access_token {
        request = request.bearer_auth(token);
    }
    let response = request
        .send()
        .await
        .map_err(|_| "capture_approval_failed".to_string())?;
    if !response.status().is_success() {
        return Err("capture_approval_denied".into());
    }
    Ok(response)
}

#[cfg(windows)]
async fn authorize_capture(
    server_url: String,
    session_id: String,
    device_id: Option<String>,
    host_token: String,
    access_token: Option<String>,
    body: serde_json::Value,
    request_id: String,
    state: &AppState,
) -> Result<CaptureApproval, String> {
    if state.capture_starting.swap(true, Ordering::AcqRel) {
        return Err("capture_busy".into());
    }
    let _flight = FlightGuard(&state.capture_starting);
    let mut base = reqwest::Url::parse(&server_url).map_err(|_| "invalid_service")?;
    let local = matches!(base.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    let lan_test_http = cfg!(feature = "lan-test")
        && cfg!(debug_assertions)
        && base.scheme() == "http"
        && is_private_lan_ipv4(base.host_str());
    if !(base.scheme() == "https"
        || cfg!(debug_assertions) && local && base.scheme() == "http"
        || lan_test_http)
        || !base.username().is_empty()
        || base.password().is_some()
        || base.query().is_some()
        || base.fragment().is_some()
        || base.path() != "/"
    {
        return Err("invalid_service".into());
    }
    let valid_id = |value: &str| {
        !value.is_empty()
            && value.len() <= 128
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    };
    if !valid_id(&session_id)
        || !valid_id(&request_id)
        || device_id.as_deref().is_some_and(|id| !valid_id(id))
        || host_token.len() < 16
        || host_token.len() > 512
        || access_token
            .as_ref()
            .is_some_and(|token| token.is_empty() || token.len() > 4096)
    {
        return Err("invalid_capture_request".into());
    }
    let generation = {
        let mut capture = state.capture.lock().map_err(|_| "capture_busy")?;
        if capture.request_id.is_some() {
            return Err("capture_busy".into());
        }
        capture.generation = capture.generation.wrapping_add(1);
        capture.request_id = Some(request_id.clone());
        capture.generation
    };
    let _pending = PendingCaptureGuard {
        state: state.capture.clone(),
        request_id,
    };
    let path = match device_id.as_deref() {
        Some(device) => format!("/api/v1/devices/{device}/direct-sessions/{session_id}/accept"),
        None => format!("/api/v1/share-sessions/{session_id}/approve"),
    };
    base.set_path(&path);
    let client = capture_approval_client(local || lan_test_http)?;
    let capture = tauri::async_runtime::spawn_blocking(desktop_capture::Capture::start)
        .await
        .map_err(|_| "capture_start_failed")??;
    {
        let active = state.capture.lock().map_err(|_| "capture_busy")?;
        if active.generation != generation {
            return Err("capture_cancelled".into());
        }
    }
    let mut response = send_capture_approval(&client, base, &body, access_token.as_deref()).await?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "invalid_capture_approval")?
    {
        if bytes.len() + chunk.len() > 65536 {
            return Err("invalid_capture_approval".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let approval: CaptureApproval =
        serde_json::from_slice(&bytes).map_err(|_| "invalid_capture_approval")?;
    if approval.id != session_id
        || approval.state != "AUTHORIZED_ACTIVE"
        || approval.controller_token.len() < 16
        || approval.controller_token.len() > 512
        || approval.host_device_id.as_deref() != device_id.as_deref()
    {
        return Err("invalid_capture_approval".into());
    }
    let expiry = capture_expiry_millis(&approval.expires_at, now_ms())?;
    let mut capture_state = state.capture.lock().map_err(|_| "capture_busy")?;
    if capture_state.generation != generation {
        return Err("capture_cancelled".into());
    }
    let mut permission = state.permission.lock().map_err(|_| "input_unavailable")?;
    release_pressed(&mut permission).map_err(|_| "input_release_failed")?;
    permission.authorized = true;
    permission.session_token = Some(approval.controller_token.clone());
    permission.expires_at_ms = Some(expiry);
    permission.lease_deadline = Some(Instant::now() + INITIAL_INPUT_LEASE);
    permission.recent_events.clear();
    capture_state.active = Some((approval.controller_token.clone(), capture));
    Ok(approval)
}

#[tauri::command]
async fn accept_direct_capture(
    server_url: String,
    access_token: String,
    device_id: String,
    session_id: String,
    host_token: String,
    request_id: String,
    state: State<'_, AppState>,
) -> Result<CaptureApproval, String> {
    #[cfg(not(windows))]
    {
        let _ = (
            server_url,
            access_token,
            device_id,
            session_id,
            host_token,
            request_id,
            state,
        );
        Err("windows_host_required".into())
    }
    #[cfg(windows)]
    {
        authorize_capture(
            server_url,
            session_id,
            Some(device_id),
            host_token.clone(),
            Some(access_token),
            serde_json::json!({"hostToken":host_token}),
            request_id,
            &state,
        )
        .await
    }
}

#[tauri::command]
async fn accept_code_capture(
    server_url: String,
    session_id: String,
    host_token: String,
    request_id: String,
    state: State<'_, AppState>,
) -> Result<CaptureApproval, String> {
    #[cfg(not(windows))]
    {
        let _ = (server_url, session_id, host_token, request_id, state);
        Err("windows_host_required".into())
    }
    #[cfg(windows)]
    {
        authorize_capture(
            server_url,
            session_id,
            None,
            host_token.clone(),
            None,
            serde_json::json!({"token":host_token}),
            request_id,
            &state,
        )
        .await
    }
}

#[tauri::command]
fn list_desktop_displays(
    session_token: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    #[cfg(not(windows))]
    {
        let _ = (session_token, state);
        Err("windows_host_required".into())
    }
    #[cfg(windows)]
    {
        let capture = state.capture.lock().map_err(|_| "capture_unavailable")?;
        let (active_token, active_capture) =
            capture.active.as_ref().ok_or("capture_unavailable")?;
        if active_token != &session_token {
            return Err("capture_not_owned".into());
        }
        let permission = state.permission.lock().map_err(|_| "input_unavailable")?;
        if !permission_is_live(&permission, now_ms())
            || permission.session_token.as_deref() != Some(&session_token)
        {
            return Err("direct_access_expired".into());
        }
        drop(permission);
        let displays = desktop_capture::list_displays()?;
        serde_json::to_value(serde_json::json!({
            "displays": displays,
            "selectedId": active_capture.current_display().id,
        }))
        .map_err(|_| "display_serialization_failed".into())
    }
}

#[tauri::command]
fn select_desktop_display(
    session_token: String,
    display_id: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    #[cfg(not(windows))]
    {
        let _ = (session_token, display_id, state);
        Err("windows_host_required".into())
    }
    #[cfg(windows)]
    {
        if display_id.is_empty()
            || display_id.len() > 128
            || display_id.chars().any(char::is_control)
        {
            return Err("invalid_display_id".into());
        }
        if state.capture_starting.swap(true, Ordering::AcqRel) {
            return Err("capture_busy".into());
        }
        let _starting = FlightGuard(&state.capture_starting);
        let drain_deadline = Instant::now() + Duration::from_secs(2);
        while state.capture_pulling.load(Ordering::Acquire) {
            if Instant::now() >= drain_deadline {
                return Err("capture_busy".into());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let mut capture = state.capture.lock().map_err(|_| "capture_unavailable")?;
        if state.capture_pulling.load(Ordering::Acquire) {
            return Err("capture_busy".into());
        }
        let (active_token, active_capture) =
            capture.active.as_mut().ok_or("capture_unavailable")?;
        if active_token != &session_token {
            return Err("capture_not_owned".into());
        }
        let mut permission = state.permission.lock().map_err(|_| "input_unavailable")?;
        if !permission_is_live(&permission, now_ms())
            || permission.session_token.as_deref() != Some(&session_token)
        {
            return Err("direct_access_expired".into());
        }
        let current_display = active_capture.current_display();
        let release_adapter = WindowsInputAdapter {
            display: display_coordinate_adapter(Some(&current_display)),
        };
        release_pressed_with_adapter(&mut permission, &release_adapter)
            .map_err(|_| "input_release_failed")?;
        drop(permission);
        let display = active_capture.select_display(&display_id)?;
        let mut result = serde_json::to_value(display)
            .map_err(|_| "display_serialization_failed".to_string())?;
        result["inputEpoch"] = active_capture.input_epoch().into();
        Ok(result)
    }
}

#[tauri::command]
async fn add_shared_display(
    session_token: String,
    request_id: String,
    display_id: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    #[cfg(not(windows))]
    {
        let _ = (session_token, request_id, display_id, state);
        Err("windows_host_required".into())
    }
    #[cfg(windows)]
    {
        if request_id.is_empty()
            || request_id.len() > 128
            || request_id.chars().any(char::is_control)
        {
            return Err("invalid_capture_request".into());
        }
        if display_id.is_empty()
            || display_id.len() > 128
            || display_id.chars().any(char::is_control)
        {
            return Err("invalid_display_id".into());
        }
        if state.capture_starting.swap(true, Ordering::AcqRel) {
            return Err("capture_busy".into());
        }
        let _starting = FlightGuard(&state.capture_starting);
        let drain_deadline = Instant::now() + Duration::from_secs(2);
        while state.capture_pulling.load(Ordering::Acquire) {
            if Instant::now() >= drain_deadline {
                return Err("capture_busy".into());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let generation = {
            let capture = state.capture.lock().map_err(|_| "capture_unavailable")?;
            if capture.request_id.as_deref() != Some(&request_id) {
                return Err("capture_not_owned".into());
            }
            let (active_token, active_capture) =
                capture.active.as_ref().ok_or("capture_unavailable")?;
            if active_token != &session_token {
                return Err("capture_not_owned".into());
            }
            if active_capture.current_display().id == display_id {
                return Err("display_already_shared".into());
            }
            if capture.shared_displays.len() >= MAX_SHARED_DISPLAY_SLOTS {
                return Err("display_limit".into());
            }
            if capture
                .shared_displays
                .values()
                .any(|slot| slot.display_id == display_id)
            {
                return Err("display_already_shared".into());
            }
            capture.generation
        };
        {
            let permission = state.permission.lock().map_err(|_| "input_unavailable")?;
            if !permission_is_live(&permission, now_ms())
                || permission.session_token.as_deref() != Some(&session_token)
            {
                return Err("direct_access_expired".into());
            }
        }
        let display_id_for_worker = display_id.clone();
        let (mut capture, display, display_epoch) =
            tauri::async_runtime::spawn_blocking(move || {
                let mut capture = desktop_capture::Capture::start()?;
                let display = capture.select_display(&display_id_for_worker)?;
                let display_epoch = capture.input_epoch();
                capture.confirm_display_switch(display_epoch)?;
                Ok::<_, String>((capture, display, display_epoch))
            })
            .await
            .map_err(|_| "capture_start_failed")??;
        if state.capture_pulling.load(Ordering::Acquire) {
            return Err("capture_busy".into());
        }
        let slot_id = Uuid::new_v4().to_string();
        let mut state_capture = state.capture.lock().map_err(|_| "capture_unavailable")?;
        if state_capture.generation != generation
            || state_capture.request_id.as_deref() != Some(&request_id)
        {
            return Err("capture_ended".into());
        }
        let (active_token, active_capture) =
            state_capture.active.as_ref().ok_or("capture_ended")?;
        if active_token != &session_token
            || active_capture.current_display().id == display_id
            || state_capture.shared_displays.len() >= MAX_SHARED_DISPLAY_SLOTS
        {
            return Err("capture_ended".into());
        }
        let permission = state.permission.lock().map_err(|_| "input_unavailable")?;
        if !permission_is_live(&permission, now_ms())
            || permission.session_token.as_deref() != Some(&session_token)
        {
            return Err("direct_access_expired".into());
        }
        state_capture.shared_displays.insert(
            slot_id.clone(),
            SharedDisplayCapture {
                display_id,
                display_epoch,
                capture,
                pulling: Arc::new(AtomicBool::new(false)),
            },
        );
        serde_json::to_value(serde_json::json!({
            "slotId": slot_id,
            "displayEpoch": display_epoch,
            "display": display,
        }))
        .map_err(|_| "display_serialization_failed".into())
    }
}

#[tauri::command]
fn remove_shared_display(
    session_token: String,
    request_id: String,
    slot_id: String,
    display_epoch: u32,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    #[cfg(not(windows))]
    {
        let _ = (session_token, request_id, slot_id, display_epoch, state);
        Err("windows_host_required".into())
    }
    #[cfg(windows)]
    {
        if request_id.is_empty()
            || request_id.len() > 128
            || request_id.chars().any(char::is_control)
            || slot_id.is_empty()
            || slot_id.len() > 64
            || slot_id.chars().any(char::is_control)
        {
            return Err("invalid_display_slot".into());
        }
        let permission = state.permission.lock().map_err(|_| "input_unavailable")?;
        if !permission_is_live(&permission, now_ms())
            || permission.session_token.as_deref() != Some(&session_token)
        {
            return Err("direct_access_expired".into());
        }
        drop(permission);
        let mut capture = state.capture.lock().map_err(|_| "capture_unavailable")?;
        if capture.request_id.as_deref() != Some(&request_id) {
            return Err("capture_not_owned".into());
        }
        let (active_token, _) = capture.active.as_ref().ok_or("capture_unavailable")?;
        if active_token != &session_token {
            return Err("capture_not_owned".into());
        }
        let Some(slot) = capture.shared_displays.get(&slot_id) else {
            return Ok(false);
        };
        if slot.display_epoch != display_epoch {
            return Err("stale_display_epoch".into());
        }
        capture.shared_displays.remove(&slot_id);
        Ok(true)
    }
}

#[tauri::command]
async fn next_shared_display_frame(
    session_token: String,
    request_id: String,
    slot_id: String,
    display_epoch: u32,
    timeout_ms: Option<u32>,
    force_full: Option<bool>,
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(not(windows))]
    {
        let _ = (
            session_token,
            request_id,
            slot_id,
            display_epoch,
            timeout_ms,
            force_full,
            state,
        );
        Err("windows_host_required".into())
    }
    #[cfg(windows)]
    {
        {
            let permission = state.permission.lock().map_err(|_| "input_unavailable")?;
            if !permission_is_live(&permission, now_ms())
                || permission.session_token.as_deref() != Some(&session_token)
            {
                return Err("direct_access_expired".into());
            }
        }
        let (generation, sender, pulling) = {
            let capture = state.capture.lock().map_err(|_| "capture_unavailable")?;
            if capture.request_id.as_deref() != Some(&request_id) {
                return Err("capture_not_owned".into());
            }
            let (active_token, _) = capture.active.as_ref().ok_or("capture_unavailable")?;
            if active_token != &session_token {
                return Err("capture_not_owned".into());
            }
            let slot = capture
                .shared_displays
                .get(&slot_id)
                .ok_or("capture_ended")?;
            if slot.display_epoch != display_epoch {
                return Err("stale_display_epoch".into());
            }
            (
                capture.generation,
                slot.capture.requester(),
                slot.pulling.clone(),
            )
        };
        if pulling.swap(true, Ordering::AcqRel) {
            return Err("capture_busy".into());
        }
        let _flight = FlightGuard(&pulling);
        let acquire_timeout_ms = desktop_capture::bounded_acquire_timeout_ms(timeout_ms);
        let force_full = force_full.unwrap_or(false);
        let data = tauri::async_runtime::spawn_blocking(move || {
            let (tx, rx) = std::sync::mpsc::channel();
            let request = if force_full {
                desktop_capture::FrameRequest::full_frame(tx, acquire_timeout_ms)
            } else {
                desktop_capture::FrameRequest::new(tx, acquire_timeout_ms)
            };
            sender.try_send(request).map_err(|_| "capture_busy")?;
            rx.recv_timeout(Duration::from_secs(2))
                .map_err(|_| "capture_timeout")?
        })
        .await
        .map_err(|_| "capture_failed")??;
        {
            let capture = state.capture.lock().map_err(|_| "capture_unavailable")?;
            let slot = capture
                .shared_displays
                .get(&slot_id)
                .ok_or("capture_ended")?;
            if capture.generation != generation || slot.display_epoch != display_epoch {
                return Err("capture_ended".into());
            }
        }
        {
            let permission = state.permission.lock().map_err(|_| "input_unavailable")?;
            if !permission_is_live(&permission, now_ms())
                || permission.session_token.as_deref() != Some(&session_token)
            {
                return Err("direct_access_expired".into());
            }
        }
        Ok(tauri::ipc::Response::new(data))
    }
}

#[tauri::command]
fn confirm_display_switch(
    session_token: String,
    input_epoch: u32,
    state: State<'_, AppState>,
) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = (session_token, input_epoch, state);
        Err("windows_host_required".into())
    }
    #[cfg(windows)]
    {
        let mut capture = state.capture.lock().map_err(|_| "capture_unavailable")?;
        let (active_token, active_capture) =
            capture.active.as_mut().ok_or("capture_unavailable")?;
        if active_token != &session_token {
            return Err("capture_not_owned".into());
        }
        let permission = state.permission.lock().map_err(|_| "input_unavailable")?;
        if !permission_is_live(&permission, now_ms())
            || permission.session_token.as_deref() != Some(&session_token)
        {
            return Err("direct_access_expired".into());
        }
        active_capture.confirm_display_switch(input_epoch)
    }
}

#[tauri::command]
fn local_device_name() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMPUTERNAME")
            .ok()
            .filter(|name| !name.trim().is_empty() && name.len() <= 255)
            .unwrap_or_else(|| "Windows PC".into())
    }
    #[cfg(not(windows))]
    {
        "RemoteAssist Device".into()
    }
}

fn valid_device_fingerprint(value: &str) -> bool {
    value.len() == 36 && Uuid::parse_str(value).is_ok()
}

fn read_device_fingerprint(path: &Path) -> Result<String, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "device_identity_storage_unavailable")?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("device_identity_storage_unavailable".to_string());
    }
    let value = fs::read_to_string(path).map_err(|_| "device_identity_storage_unavailable")?;
    if !valid_device_fingerprint(&value) {
        return Err("device_identity_storage_unavailable".to_string());
    }
    Ok(value)
}

fn load_or_create_device_fingerprint(
    directory: &Path,
    existing_fingerprint: Option<&str>,
) -> Result<String, String> {
    fs::create_dir_all(directory).map_err(|_| "device_identity_storage_unavailable")?;
    let destination = directory.join(DEVICE_FINGERPRINT_FILE);
    match fs::symlink_metadata(&destination) {
        Ok(_) => return read_device_fingerprint(&destination),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("device_identity_storage_unavailable".to_string()),
    }

    let fingerprint = existing_fingerprint
        .filter(|value| valid_device_fingerprint(value))
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let temporary = directory.join(format!(".device-fingerprint.{}.tmp", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temporary)
        .map_err(|_| "device_identity_storage_unavailable")?;
    if file.write_all(fingerprint.as_bytes()).is_err() || file.sync_all().is_err() {
        let _ = fs::remove_file(&temporary);
        return Err("device_identity_storage_unavailable".to_string());
    }
    drop(file);

    let result = match fs::hard_link(&temporary, &destination) {
        Ok(()) => Ok(fingerprint),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            read_device_fingerprint(&destination)
        }
        Err(_) => Err("device_identity_storage_unavailable".to_string()),
    };
    let _ = fs::remove_file(&temporary);
    result
}

#[tauri::command]
fn local_device_fingerprint(
    existing_fingerprint: Option<String>,
    app: AppHandle,
) -> Result<String, String> {
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "device_identity_storage_unavailable")?;
    load_or_create_device_fingerprint(&directory, existing_fingerprint.as_deref())
}

#[tauri::command]
fn clear_direct_capture(request_id: String, state: State<'_, AppState>) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = (request_id, state);
        Ok(())
    }
    #[cfg(windows)]
    {
        let mut capture = state.capture.lock().map_err(|_| "capture_unavailable")?;
        if capture
            .request_id
            .as_deref()
            .is_some_and(|active_request_id| active_request_id != request_id)
        {
            return Ok(());
        }

        {
            let mut permission = state.permission.lock().map_err(|_| "input_unavailable")?;
            let adapter = platform_input_adapter();
            clear_direct_capture_request(&mut capture, &mut permission, &request_id, &adapter)
                .map_err(|_| "input_release_failed")?;
        }
        Ok(())
    }
}

#[tauri::command]
async fn next_desktop_frame(
    session_token: String,
    timeout_ms: Option<u32>,
    force_full: Option<bool>,
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(not(windows))]
    {
        let _ = (session_token, timeout_ms, force_full, state);
        Err("windows_host_required".into())
    }
    #[cfg(windows)]
    {
        if state.capture_starting.load(Ordering::Acquire) {
            return Err("capture_busy".into());
        }
        if state.capture_pulling.swap(true, Ordering::AcqRel) {
            return Err("capture_busy".into());
        }
        let _flight = FlightGuard(&state.capture_pulling);
        if state.capture_starting.load(Ordering::Acquire) {
            return Err("capture_busy".into());
        }
        {
            let p = state.permission.lock().map_err(|_| "input_unavailable")?;
            if !permission_is_live(&p, now_ms())
                || p.session_token.as_deref() != Some(&session_token)
            {
                return Err("direct_access_expired".into());
            }
        }
        let (generation, sender) = {
            let lock = state.capture.lock().map_err(|_| "capture_unavailable")?;
            let (token, capture) = lock.active.as_ref().ok_or("capture_unavailable")?;
            if token != &session_token {
                return Err("capture_not_owned".into());
            }
            (lock.generation, capture.requester())
        };
        let acquire_timeout_ms = desktop_capture::bounded_acquire_timeout_ms(timeout_ms);
        let force_full = force_full.unwrap_or(false);
        let data = tauri::async_runtime::spawn_blocking(move || {
            let (tx, rx) = std::sync::mpsc::channel();
            let request = if force_full {
                desktop_capture::FrameRequest::full_frame(tx, acquire_timeout_ms)
            } else {
                desktop_capture::FrameRequest::new(tx, acquire_timeout_ms)
            };
            sender.try_send(request).map_err(|_| "capture_busy")?;
            rx.recv_timeout(Duration::from_secs(2))
                .map_err(|_| "capture_timeout")?
        })
        .await
        .map_err(|_| "capture_failed")??;
        {
            let lock = state.capture.lock().map_err(|_| "capture_unavailable")?;
            if lock.generation != generation || lock.active.is_none() {
                return Err("capture_ended".into());
            }
        }
        {
            let p = state.permission.lock().map_err(|_| "input_unavailable")?;
            if !permission_is_live(&p, now_ms())
                || p.session_token.as_deref() != Some(&session_token)
            {
                return Err("direct_access_expired".into());
            }
        }
        Ok(tauri::ipc::Response::new(data))
    }
}

fn release_pressed(permission: &mut PermissionAdapter) -> Result<(), InputError> {
    let adapter = platform_input_adapter();
    release_pressed_with_adapter(permission, &adapter)
}

fn release_pressed_with_adapter(
    permission: &mut PermissionAdapter,
    adapter: &impl InputAdapter,
) -> Result<(), InputError> {
    let mut failed = false;
    for key in permission.pressed_keys.clone() {
        if adapter.release(Some(key), None).is_ok() {
            permission.pressed_keys.remove(&key);
        } else {
            failed = true;
        }
    }
    for button in permission.pressed_buttons.clone() {
        if adapter.release(None, Some(button)).is_ok() {
            permission.pressed_buttons.remove(&button);
        } else {
            failed = true;
        }
    }
    if failed {
        Err(InputError::SendInputFailed)
    } else {
        Ok(())
    }
}

fn revoke_permission(permission: &mut PermissionAdapter) -> Result<(), InputError> {
    let adapter = platform_input_adapter();
    revoke_permission_with_adapter(permission, &adapter)
}

fn revoke_permission_with_adapter(
    permission: &mut PermissionAdapter,
    adapter: &impl InputAdapter,
) -> Result<(), InputError> {
    permission.authorized = false;
    permission.session_token = None;
    permission.expires_at_ms = None;
    permission.lease_deadline = None;
    permission.recent_events.clear();
    release_pressed_with_adapter(permission, adapter)
}

#[tauri::command]
fn release_remote_inputs(
    session_token: String,
    state: State<'_, AppState>,
) -> Result<(), InputError> {
    let mut permission = state
        .permission
        .lock()
        .map_err(|_| InputError::NotAuthorized)?;
    if !permission.authorized || permission.session_token.as_deref() != Some(session_token.as_str())
    {
        return Err(InputError::NotAuthorized);
    }
    release_pressed(&mut permission)
}

fn permission_is_live(permission: &PermissionAdapter, now: u64) -> bool {
    permission.authorized
        && permission.expires_at_ms.is_some_and(|expiry| now < expiry)
        && permission
            .lease_deadline
            .is_some_and(|expiry| Instant::now() < expiry)
}

#[tauri::command]
fn renew_input_lease(session_token: String, state: State<'_, AppState>) -> Result<(), InputError> {
    let mut permission = state
        .permission
        .lock()
        .map_err(|_| InputError::NotAuthorized)?;
    if !permission_is_live(&permission, now_ms()) {
        let _ = revoke_permission(&mut permission);
        return Err(InputError::NotAuthorized);
    }
    if permission.session_token.as_deref() != Some(session_token.as_str()) {
        return Err(InputError::InvalidSessionToken);
    }
    permission.lease_deadline = Some(Instant::now() + INPUT_LEASE);
    Ok(())
}

#[tauri::command]
fn read_stored_auth() -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        return read_stored_auth_for_target(AUTH_CREDENTIAL_TARGET);
    }
    #[cfg(not(windows))]
    Err("secure_credential_store_unavailable".to_string())
}

#[cfg(windows)]
fn read_stored_auth_for_target(target: &str) -> Result<Option<String>, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Security::Credentials::{
        CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
    };

    let target_name = target.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    let mut credential: *mut CREDENTIALW = std::ptr::null_mut();
    let read_result = unsafe {
        CredReadW(
            PCWSTR(target_name.as_ptr()),
            CRED_TYPE_GENERIC,
            None,
            &mut credential,
        )
    };
    if !normalize_credential_read_result(read_result)? {
        return Ok(None);
    }
    if credential.is_null() {
        return Err("stored_auth_invalid_encoding".to_string());
    }
    let result = unsafe {
        let entry = &*credential;
        decode_stored_auth_blob(entry.CredentialBlob, entry.CredentialBlobSize)
    };
    unsafe { CredFree(credential.cast()) };
    result.map(Some)
}

#[cfg(windows)]
fn normalize_credential_read_result(result: windows::core::Result<()>) -> Result<bool, String> {
    use windows::core::HRESULT;
    use windows::Win32::Foundation::ERROR_NOT_FOUND;

    match result {
        Ok(()) => Ok(true),
        Err(error) if error.code() == HRESULT::from_win32(ERROR_NOT_FOUND.0) => Ok(false),
        Err(_) => Err("credential_store_read_failed".to_string()),
    }
}

#[cfg(windows)]
fn decode_stored_auth_blob(blob: *const u8, length: u32) -> Result<String, String> {
    let length = length as usize;
    if blob.is_null() || length == 0 || length > MAX_STORED_AUTH_BYTES {
        return Err("stored_auth_invalid_encoding".to_string());
    }

    let bytes = unsafe { std::slice::from_raw_parts(blob, length) };
    String::from_utf8(bytes.to_vec()).map_err(|_| "stored_auth_invalid_encoding".to_string())
}

#[tauri::command]
fn write_stored_auth(auth_state: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        return write_stored_auth_for_target(AUTH_CREDENTIAL_TARGET, auth_state);
    }
    #[cfg(not(windows))]
    {
        if auth_state.len() > MAX_STORED_AUTH_BYTES {
            return Err("stored_auth_too_large".to_string());
        }
        Err("secure_credential_store_unavailable".to_string())
    }
}

#[cfg(windows)]
fn write_stored_auth_for_target(target: &str, auth_state: String) -> Result<(), String> {
    use windows::core::PWSTR;
    use windows::Win32::Security::Credentials::{
        CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    if auth_state.len() > MAX_STORED_AUTH_BYTES {
        return Err("stored_auth_too_large".to_string());
    }
    let mut target_name: Vec<u16> = target.encode_utf16().chain(Some(0)).collect();
    let mut username: Vec<u16> = "RemoteAssist".encode_utf16().chain(Some(0)).collect();
    let mut blob = auth_state.into_bytes();
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: PWSTR(target_name.as_mut_ptr()),
        CredentialBlobSize: blob.len() as u32,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        UserName: PWSTR(username.as_mut_ptr()),
        ..Default::default()
    };
    let result = unsafe { CredWriteW(&credential, 0) }
        .map_err(|_| "credential_store_write_failed".to_string());
    blob.fill(0);
    result
}

#[cfg(windows)]
fn normalize_credential_delete_result(result: windows::core::Result<()>) -> Result<(), String> {
    use windows::core::HRESULT;
    use windows::Win32::Foundation::ERROR_NOT_FOUND;

    match result {
        Ok(()) => Ok(()),
        Err(error) if error.code() == HRESULT::from_win32(ERROR_NOT_FOUND.0) => Ok(()),
        Err(_) => Err("credential_store_delete_failed".to_string()),
    }
}

#[cfg(windows)]
fn delete_credential_with(
    target: &str,
    delete: impl FnOnce(&str) -> windows::core::Result<()>,
) -> Result<(), String> {
    normalize_credential_delete_result(delete(target))
}

#[tauri::command]
fn delete_stored_auth() -> Result<(), String> {
    #[cfg(windows)]
    {
        return delete_stored_auth_for_target(AUTH_CREDENTIAL_TARGET);
    }
    #[cfg(not(windows))]
    Err("secure_credential_store_unavailable".to_string())
}

#[cfg(windows)]
fn delete_stored_auth_for_target(target: &str) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};

    delete_credential_with(target, |target| {
        let target_name = target.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
        unsafe { CredDeleteW(PCWSTR(target_name.as_ptr()), CRED_TYPE_GENERIC, None) }
    })
}

#[tauri::command]
fn send_input_event(event: InputEvent, state: State<'_, AppState>) -> Result<(), InputError> {
    #[cfg(windows)]
    let capture = state
        .capture
        .lock()
        .map_err(|_| InputError::NotAuthorized)?;
    let now = now_ms();
    let mut permission = state
        .permission
        .lock()
        .map_err(|_| InputError::NotAuthorized)?;
    validate_adapter_permission(&event, &mut permission, now)?;
    #[cfg(windows)]
    {
        let (session_token, active_capture) =
            capture.active.as_ref().ok_or(InputError::NotAuthorized)?;
        if session_token != &event.session_token {
            return Err(InputError::NotAuthorized);
        }
        if !active_capture.accepts_input_epoch(
            event
                .payload
                .get("displayEpoch")
                .and_then(|value| value.as_u64()),
        ) {
            return Err(InputError::StaleDisplayEpoch);
        }
        let display = active_capture.current_display();
        WindowsInputAdapter {
            display: display_coordinate_adapter(Some(&display)),
        }
        .send(&event)?;
    }
    #[cfg(not(windows))]
    platform_input_adapter().send(&event)?;
    track_pressed(&event, &mut permission);
    Ok(())
}

fn track_pressed(event: &InputEvent, permission: &mut PermissionAdapter) {
    match event.event_type {
        InputType::KeyDown | InputType::KeyUp => {
            if let Ok(key) = virtual_key_value(&event.payload) {
                if matches!(event.event_type, InputType::KeyDown) {
                    permission.pressed_keys.insert(key);
                } else {
                    permission.pressed_keys.remove(&key);
                }
            }
        }
        InputType::MouseDown | InputType::MouseUp => {
            if let Some(button @ 0..=2) = event.payload.get("button").and_then(|v| v.as_i64()) {
                if matches!(event.event_type, InputType::MouseDown) {
                    permission.pressed_buttons.insert(button);
                } else {
                    permission.pressed_buttons.remove(&button);
                }
            }
        }
        _ => {}
    }
}

fn validate_adapter_permission(
    event: &InputEvent,
    permission: &mut PermissionAdapter,
    now: u64,
) -> Result<(), InputError> {
    if !permission_is_live(permission, now) {
        let _ = revoke_permission(permission);
        return Err(InputError::NotAuthorized);
    }
    if event.ts.abs_diff(now) > MAX_EVENT_AGE_MS {
        return Err(InputError::InvalidTimestamp);
    }
    if !permission.authorized {
        return Err(InputError::NotAuthorized);
    }
    if permission.session_token.as_deref() != Some(event.session_token.as_str()) {
        return Err(InputError::InvalidSessionToken);
    }
    if matches!(event.event_type, InputType::KeyUp | InputType::MouseUp) {
        return Ok(());
    }
    permission
        .recent_events
        .retain(|seen| now.saturating_sub(*seen) < 1_000);
    let cost = if matches!(event.event_type, InputType::TextInput) {
        text_input_units(&event.payload)?.len().div_ceil(8)
    } else {
        1
    };
    if permission.recent_events.len() + cost > MAX_EVENTS_PER_SECOND {
        return Err(InputError::RateLimited);
    }
    permission
        .recent_events
        .extend(std::iter::repeat_n(now, cost));
    Ok(())
}

#[cfg(windows)]
fn platform_input_adapter() -> impl InputAdapter {
    WindowsInputAdapter {
        display: display_coordinate_adapter(None),
    }
}

#[cfg(not(windows))]
fn platform_input_adapter() -> impl InputAdapter {
    WindowsInputAdapter {
        display: DisplayCoordinateAdapter::default(),
    }
}

#[cfg(windows)]
fn display_coordinate_adapter(
    display: Option<&desktop_capture::DisplayInfo>,
) -> DisplayCoordinateAdapter {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN,
        SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    };

    let virtual_left = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let virtual_top = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let virtual_width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) }.max(1) as u32;
    let virtual_height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) }.max(1) as u32;
    let (display_left, display_top, display_width, display_height) = match display {
        Some(display) => (
            display.origin_x,
            display.origin_y,
            display.width.max(1),
            display.height.max(1),
        ),
        None => (
            0,
            0,
            unsafe { GetSystemMetrics(SM_CXSCREEN) }.max(1) as u32,
            unsafe { GetSystemMetrics(SM_CYSCREEN) }.max(1) as u32,
        ),
    };
    DisplayCoordinateAdapter {
        display_left,
        display_top,
        display_width,
        display_height,
        virtual_left,
        virtual_top,
        virtual_width,
        virtual_height,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::from_secs(0))
        .as_millis() as u64
}

#[cfg(windows)]
fn capture_expiry_millis(expires_at: &str, now: u64) -> Result<u64, &'static str> {
    let expiry_ns =
        time::OffsetDateTime::parse(expires_at, &time::format_description::well_known::Rfc3339)
            .map_err(|_| "invalid_expiry")?
            .unix_timestamp_nanos();
    let now_ns = i128::from(now) * 1_000_000;
    if expiry_ns <= now_ns || expiry_ns - now_ns > 8 * 60 * 60 * 1_000_000_000 {
        return Err("invalid_expiry");
    }
    let expiry_ms = u64::try_from(expiry_ns / 1_000_000).map_err(|_| "invalid_expiry")?;
    if expiry_ms <= now {
        return Err("invalid_expiry");
    }
    Ok(expiry_ms)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .setup(|app| {
            let permission = Arc::downgrade(&app.state::<AppState>().permission);
            #[cfg(windows)]
            let capture = Arc::downgrade(&app.state::<AppState>().capture);
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_millis(500));
                let Some(permission) = permission.upgrade() else {
                    break;
                };
                #[cfg(windows)]
                let capture = match capture.upgrade() {
                    Some(value) => value,
                    None => break,
                };
                #[cfg(windows)]
                let mut capture = match capture.lock() {
                    Ok(value) => value,
                    Err(_) => continue,
                };
                if let Ok(mut permission) = permission.lock() {
                    if permission.authorized && !permission_is_live(&permission, now_ms()) {
                        let _ = revoke_permission(&mut permission);
                    } else if !permission.authorized {
                        let _ = release_pressed(&mut permission);
                    }
                    #[cfg(windows)]
                    if !permission.authorized && capture.active.is_some() {
                        capture.clear();
                    }
                };
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(
                event,
                tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
            ) {
                window.state::<AppState>().system_audio.shutdown();
                #[cfg(windows)]
                if let Ok(mut capture) = window.state::<AppState>().capture.lock() {
                    capture.clear();
                }
                if let Ok(mut permission) = window.state::<AppState>().permission.lock() {
                    let _ = revoke_permission(&mut permission);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            clear_input_authorization,
            release_remote_inputs,
            renew_input_lease,
            read_stored_auth,
            write_stored_auth,
            delete_stored_auth,
            send_input_event,
            accept_direct_capture,
            accept_code_capture,
            list_desktop_displays,
            select_desktop_display,
            add_shared_display,
            remove_shared_display,
            next_shared_display_frame,
            confirm_display_switch,
            next_desktop_frame,
            clear_direct_capture,
            local_device_name,
            local_device_fingerprint,
            start_system_audio_capture,
            stop_system_audio_capture
        ])
        .run(tauri::generate_context!())
        .expect("failed to run RemoteAssist");
}

struct WindowsInputAdapter {
    display: DisplayCoordinateAdapter,
}

#[cfg(not(windows))]
impl InputAdapter for WindowsInputAdapter {
    fn send(&self, _event: &InputEvent) -> Result<(), InputError> {
        Err(InputError::PlatformNotSupported)
    }
    fn release(&self, _key: Option<u16>, _button: Option<i64>) -> Result<(), InputError> {
        Err(InputError::PlatformNotSupported)
    }
}

#[cfg(windows)]
impl InputAdapter for WindowsInputAdapter {
    fn send(&self, event: &InputEvent) -> Result<(), InputError> {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
            KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK,
            MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY,
        };

        if matches!(event.event_type, InputType::TextInput) {
            let units = text_input_units(&event.payload)?;
            // Unicode down/up pairs are submitted together. No clipboard or shell is involved.
            let mut inputs = Vec::with_capacity(units.len() * 2);
            for unit in units {
                let special = match unit {
                    10 => Some(13),
                    9 => Some(9),
                    _ => None,
                };
                let base = if special.is_some() {
                    Default::default()
                } else {
                    KEYEVENTF_UNICODE
                };
                for flags in [base, base | KEYEVENTF_KEYUP] {
                    inputs.push(INPUT {
                        r#type: INPUT_KEYBOARD,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT {
                                wVk: VIRTUAL_KEY(special.unwrap_or(0)),
                                wScan: if special.is_some() { 0 } else { unit },
                                dwFlags: flags,
                                time: 0,
                                dwExtraInfo: 0,
                            },
                        },
                    });
                }
            }
            let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
            if sent as usize != inputs.len() {
                // A partial array can end on a Unicode key-down; pair it before failing.
                if sent % 2 == 1 && (sent as usize) < inputs.len() {
                    unsafe {
                        SendInput(
                            &inputs[sent as usize..sent as usize + 1],
                            std::mem::size_of::<INPUT>() as i32,
                        );
                    }
                }
                return Err(InputError::SendInputFailed);
            }
            return Ok(());
        }

        let input = match event.event_type {
            InputType::MouseRelative => {
                let (dx, dy) = relative_mouse_delta(&event.payload)?;
                INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx,
                            dy,
                            dwFlags: MOUSEEVENTF_MOVE,
                            ..Default::default()
                        },
                    },
                }
            }
            InputType::MouseMove => {
                let (x, y) = mouse_xy(&self.display, &event.payload)?;
                INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: x,
                            dy: y,
                            mouseData: 0,
                            dwFlags: MOUSEEVENTF_MOVE
                                | MOUSEEVENTF_ABSOLUTE
                                | MOUSEEVENTF_VIRTUALDESK,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                }
            }
            InputType::MouseDown | InputType::MouseUp => {
                let flag = mouse_button_flag(
                    &event.payload,
                    matches!(event.event_type, InputType::MouseDown),
                )?;
                let (dx, dy, flags) = if event.payload.get("relative").and_then(|v| v.as_bool())
                    == Some(true)
                {
                    (0, 0, flag)
                } else {
                    let (x, y) = mouse_xy(&self.display, &event.payload)?;
                    (
                        x,
                        y,
                        flag | MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    )
                };
                INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx,
                            dy,
                            mouseData: 0,
                            dwFlags: flags,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                }
            }
            InputType::MouseWheel => {
                let delta = event
                    .payload
                    .get("deltaY")
                    .and_then(|v| v.as_f64())
                    .ok_or(InputError::InvalidPayload)?;
                INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: 0,
                            dy: 0,
                            mouseData: wheel_delta(delta),
                            dwFlags: MOUSEEVENTF_WHEEL,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                }
            }
            InputType::KeyDown | InputType::KeyUp => {
                let vk = windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY(
                    virtual_key_value(&event.payload)?,
                );
                INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: vk,
                            wScan: 0,
                            dwFlags: if matches!(event.event_type, InputType::KeyUp) {
                                KEYEVENTF_KEYUP
                            } else {
                                Default::default()
                            },
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                }
            }
            InputType::TextInput => return Err(InputError::InvalidPayload),
        };

        let sent = unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) };
        if sent == 0 {
            return Err(InputError::SendInputFailed);
        }
        Ok(())
    }

    fn release(&self, key: Option<u16>, button: Option<i64>) -> Result<(), InputError> {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
            MOUSEINPUT, VIRTUAL_KEY,
        };
        let input = if let Some(key) = key {
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(key),
                        dwFlags: KEYEVENTF_KEYUP,
                        ..Default::default()
                    },
                },
            }
        } else if let Some(button) = button {
            INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dwFlags: mouse_button_flag(&serde_json::json!({"button":button}), false)?,
                        ..Default::default()
                    },
                },
            }
        } else {
            return Err(InputError::InvalidPayload);
        };
        if unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) } == 1 {
            Ok(())
        } else {
            Err(InputError::SendInputFailed)
        }
    }
}

#[cfg(any(windows, test))]
fn relative_mouse_delta(payload: &serde_json::Value) -> Result<(i32, i32), InputError> {
    fn axis(value: Option<&serde_json::Value>) -> Result<i32, InputError> {
        value
            .and_then(|v| v.as_i64())
            .filter(|v| (-1024..=1024).contains(v))
            .map(|v| v as i32)
            .ok_or(InputError::InvalidPayload)
    }
    Ok((axis(payload.get("dx"))?, axis(payload.get("dy"))?))
}

fn text_input_units(payload: &serde_json::Value) -> Result<Vec<u16>, InputError> {
    let text = payload
        .get("text")
        .and_then(|value| value.as_str())
        .ok_or(InputError::InvalidPayload)?;
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.is_empty()
        || units.len() > 128
        || text
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(InputError::InvalidPayload);
    }
    Ok(units)
}

fn wheel_delta(delta: f64) -> u32 {
    // Win32 carries a signed wheel delta in an unsigned DWORD.
    // A direct float-to-u32 cast saturates negative scroll to zero.
    (-delta).clamp(-4096.0, 4096.0) as i32 as u32
}

#[cfg(windows)]
fn mouse_xy(
    display: &DisplayCoordinateAdapter,
    payload: &serde_json::Value,
) -> Result<(i32, i32), InputError> {
    let x = payload
        .get("x")
        .and_then(|v| v.as_f64())
        .ok_or(InputError::InvalidPayload)?;
    let y = payload
        .get("y")
        .and_then(|v| v.as_f64())
        .ok_or(InputError::InvalidPayload)?;
    Ok(display.normalize_point(x, y))
}

#[cfg(windows)]
fn mouse_button_flag(
    payload: &serde_json::Value,
    down: bool,
) -> Result<windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS, InputError> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
        MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    };
    let button = payload
        .get("button")
        .and_then(|v| v.as_i64())
        .ok_or(InputError::InvalidPayload)?;
    Ok(match (button, down) {
        (0, true) => MOUSEEVENTF_LEFTDOWN,
        (0, false) => MOUSEEVENTF_LEFTUP,
        (1, true) => MOUSEEVENTF_MIDDLEDOWN,
        (1, false) => MOUSEEVENTF_MIDDLEUP,
        (2, true) => MOUSEEVENTF_RIGHTDOWN,
        (2, false) => MOUSEEVENTF_RIGHTUP,
        _ => return Err(InputError::InvalidPayload),
    })
}

fn virtual_key_value(payload: &serde_json::Value) -> Result<u16, InputError> {
    let key = payload
        .get("key")
        .and_then(|v| v.as_str())
        .ok_or(InputError::InvalidPayload)?;
    let vk = match key {
        "Backspace" => 0x08,
        "Tab" => 0x09,
        "Enter" => 0x0D,
        "Shift" => 0x10,
        "Control" => 0x11,
        "Alt" => 0x12,
        "Escape" => 0x1B,
        " " => 0x20,
        "ArrowLeft" => 0x25,
        "ArrowUp" => 0x26,
        "ArrowRight" => 0x27,
        "ArrowDown" => 0x28,
        "Delete" => 0x2E,
        value if value.len() == 1 => value.as_bytes()[0].to_ascii_uppercase() as u16,
        _ => return Err(InputError::InvalidPayload),
    };
    Ok(vk)
}
