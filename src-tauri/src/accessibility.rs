// Accessibility trust check performed in the MAIN app process.
//
// Why here and not in the input_lock sidecar: System Settings grants
// Accessibility to the app's main executable (the code signature TCC matches
// against). A child/sidecar process may or may not inherit that trust,
// especially with ad-hoc signatures whose cdhash changes on every rebuild.
// Querying `AXIsProcessTrusted()` from the main process is therefore the
// authoritative signal for whether the user's authorization actually took
// effect for the currently-running binary.

#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
}

#[cfg(target_os = "macos")]
pub fn main_process_is_trusted() -> bool {
    unsafe { AXIsProcessTrusted() }
}

#[cfg(not(target_os = "macos"))]
pub fn main_process_is_trusted() -> bool {
    false
}

#[tauri::command]
pub fn check_accessibility_trust() -> bool {
    main_process_is_trusted()
}
