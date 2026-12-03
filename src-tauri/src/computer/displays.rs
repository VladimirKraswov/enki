//! Read-only display geometry. No capture, TCC changes or Space switching.
use serde_json::{json, Value};
use std::ffi::c_void;

#[repr(C)]
#[derive(Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct Size {
    width: f64,
    height: f64,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct Rect {
    origin: Point,
    size: Size,
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGGetActiveDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn CGDisplayBounds(display: u32) -> Rect;
    fn CGDisplayCopyDisplayMode(display: u32) -> *const c_void;
    fn CGDisplayModeGetPixelWidth(mode: *const c_void) -> usize;
    fn CGDisplayModeGetPixelHeight(mode: *const c_void) -> usize;
    fn CGDisplayModeRelease(mode: *const c_void);
    fn CGDisplayIsMain(display: u32) -> u32;
    fn CGDisplayIsBuiltin(display: u32) -> u32;
}

pub(super) fn tool() -> Value {
    json!({"name":"list_displays","description":"Read-only macOS active monitor inventory: display ID, built_in and primary flags, global logical bounds in points and display-mode raster dimensions (not screenshot coordinates). Window frames use these global points, including negative origins. Window screenshot actions use local pixels, NOT these points. Cua desktop capture/input currently supports only primary; use exact window targets on other monitors. This does not enumerate/switch Spaces or capture content.","inputSchema":{"type":"object","properties":{},"additionalProperties":false}})
}

fn geometry(
    id: u32,
    primary: bool,
    built_in: bool,
    bounds: Rect,
    pixels: Option<(usize, usize)>,
) -> Value {
    json!({"display_id":id.to_string(),"primary":primary,"built_in":built_in,
        "desktop_target":if primary {Some("primary")} else {None},
        "bounds_points":{"x":bounds.origin.x,"y":bounds.origin.y,"width":bounds.size.width,"height":bounds.size.height},
        "pixels":pixels.map(|(width,height)|json!({"width":width,"height":height}))})
}

pub(super) fn list() -> Result<Value, String> {
    let mut ids = [0u32; 64];
    let mut count = 0;
    // CGGetActiveDisplayList is read-only and bounds all writes to this array.
    let result = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    if result != 0 || count as usize > ids.len() {
        return Err(format!(
            "Не удалось получить мониторы macOS (CoreGraphics {result})."
        ));
    }
    let displays: Vec<_> = ids[..count as usize]
        .iter()
        .map(|&id| unsafe {
            let mode = CGDisplayCopyDisplayMode(id);
            let pixels = if mode.is_null() {
                None
            } else {
                let size = (
                    CGDisplayModeGetPixelWidth(mode),
                    CGDisplayModeGetPixelHeight(mode),
                );
                CGDisplayModeRelease(mode);
                Some(size)
            };
            geometry(
                id,
                CGDisplayIsMain(id) != 0,
                CGDisplayIsBuiltin(id) != 0,
                CGDisplayBounds(id),
                pixels,
            )
        })
        .collect();
    Ok(
        json!({"coordinate_system":"global_logical_points_top_left","displays":displays,"limit":64,"desktop_capture":"primary_only","spaces":"Use fresh list_windows space_ids/on_current_space per window; no complete Space enumeration is claimed."}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn negative_origins_and_retina_pixels_are_not_conflated() {
        let v = geometry(
            7,
            false,
            false,
            Rect {
                origin: Point {
                    x: -1920.0,
                    y: 120.0,
                },
                size: Size {
                    width: 1920.0,
                    height: 1080.0,
                },
            },
            Some((3840, 2160)),
        );
        assert_eq!(v["bounds_points"]["x"], -1920.0);
        assert_eq!(v["bounds_points"]["width"], 1920.0);
        assert_eq!(v["pixels"]["width"], 3840);
        assert!(v["desktop_target"].is_null());
        assert_eq!(v["built_in"], false);
    }
    #[test]
    fn primary_target_is_explicit_and_inventory_is_read_only() {
        let v = list().expect("CoreGraphics display inventory");
        assert!(v["displays"].as_array().is_some());
        assert_eq!(v["desktop_capture"], "primary_only");
    }
}
