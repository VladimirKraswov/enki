// SPDX-License-Identifier: Apache-2.0 OR MIT
#import <WebKit/WebKit.h>
#include <stdbool.h>

// Keep a WebKit exception inside Objective-C. It must not unwind through
// the Rust responder (the desktop release uses panic=abort).
bool wry_enki_send_scheme_response(id<WKURLSchemeTask> task,
                                  NSURLResponse *response, NSData *data) {
  @try {
    [task didReceiveResponse:response];
    if (data != nil) {
      [task didReceiveData:data];
    }
    [task didFinish];
    return true;
  } @catch (NSException *exception) {
    return false;
  }
}
