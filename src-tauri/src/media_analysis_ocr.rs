//! macOS Vision OCR over JPEGs produced by our own decoder. No network or external executable.
use std::path::Path;

#[cfg(target_os = "macos")]
#[link(name = "Vision", kind = "framework")]
extern "C" {}

#[cfg(target_os = "macos")]
pub fn screen_text(path: &Path) -> Option<String> {
    use objc2::{
        msg_send,
        rc::{autoreleasepool, Allocated, Retained},
        runtime::{AnyClass, AnyObject},
        sel,
    };
    use objc2_foundation::NSString;
    autoreleasepool(|_| {
        let path = NSString::from_str(path.to_str()?);
        // Only local paths to decoder-owned JPEGs reach this boundary. Availability
        // is checked at runtime; Vision reports failed requests through NSError.
        unsafe {
            let url: Retained<AnyObject> =
                msg_send![AnyClass::get(c"NSURL")?, fileURLWithPath: &*path];
            let options: Retained<AnyObject> =
                msg_send![AnyClass::get(c"NSDictionary")?, dictionary];
            let handler: Allocated<AnyObject> =
                msg_send![AnyClass::get(c"VNImageRequestHandler")?, alloc];
            let handler: Option<Retained<AnyObject>> =
                msg_send![handler, initWithURL: &*url, options: &*options];
            let request: Retained<AnyObject> =
                msg_send![AnyClass::get(c"VNRecognizeTextRequest")?, new];
            let _: () = msg_send![&*request, setRecognitionLevel: 1isize]; // fast
            let can_list: bool = msg_send![&*request, respondsToSelector: sel!(supportedRecognitionLanguagesAndReturnError:)];
            if can_list {
                let supported: Option<Retained<AnyObject>> = msg_send![&*request, supportedRecognitionLanguagesAndReturnError: std::ptr::null_mut::<*mut AnyObject>()];
                if let Some(supported) = supported {
                    let languages: Retained<AnyObject> =
                        msg_send![AnyClass::get(c"NSMutableArray")?, new];
                    for code in ["ru-RU", "en-US"] {
                        let name = NSString::from_str(code);
                        let available: bool = msg_send![&*supported, containsObject: &*name];
                        if available {
                            let _: () = msg_send![&*languages, addObject: &*name];
                        }
                    }
                    let count: usize = msg_send![&*languages, count];
                    if count > 0 {
                        let _: () = msg_send![&*request, setRecognitionLanguages: &*languages];
                    }
                }
            }
            let _: () = msg_send![&*request, setUsesLanguageCorrection: false];
            let requests: Retained<AnyObject> =
                msg_send![AnyClass::get(c"NSArray")?, arrayWithObject: &*request];
            let performed: bool = msg_send![&*handler?, performRequests: &*requests, error: std::ptr::null_mut::<*mut AnyObject>()];
            if !performed {
                return None;
            }
            let results: Option<Retained<AnyObject>> = msg_send![&*request, results];
            let results = results?;
            let count: usize = msg_send![&*results, count];
            let mut lines = Vec::new();
            for index in 0..count.min(100) {
                let observation: Retained<AnyObject> = msg_send![&*results, objectAtIndex: index];
                let candidates: Retained<AnyObject> =
                    msg_send![&*observation, topCandidates: 1usize];
                let candidate: Option<Retained<AnyObject>> = msg_send![&*candidates, firstObject];
                if let Some(candidate) = candidate {
                    let confidence: f32 = msg_send![&*candidate, confidence];
                    if confidence < 0.35 {
                        continue;
                    }
                    let text: Retained<NSString> = msg_send![&*candidate, string];
                    let text: String = text.to_string().chars().take(200).collect();
                    if !text.trim().is_empty() {
                        lines.push(text);
                    }
                }
            }
            (!lines.is_empty()).then(|| lines.join("\n"))
        }
    })
}

#[cfg(not(target_os = "macos"))]
pub fn screen_text(_: &Path) -> Option<String> {
    None
}
