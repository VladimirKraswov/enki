// SPDX-License-Identifier: MIT
#import <WebKit/WebKit.h>
#include <stdbool.h>
#include <stdlib.h>

extern bool wry_enki_send_scheme_response(id<WKURLSchemeTask>, NSURLResponse *, NSData *);

@interface SchemeTaskFixture : NSObject <WKURLSchemeTask>
@property NSUInteger step;
@property NSUInteger failAt;
@end

@implementation SchemeTaskFixture
- (NSURLRequest *)request { return nil; }
- (void)advance:(NSUInteger)step {
  if (step != self.step + 1 && !(step == 3 && self.step == 1)) abort();
  self.step = step;
  if (step == self.failAt) [NSException raise:NSInternalInconsistencyException format:@"fixture cancelled"];
}
- (void)didReceiveResponse:(NSURLResponse *)response { if (response == nil) abort(); [self advance:1]; }
- (void)didReceiveData:(NSData *)data { if (data.length != 3) abort(); [self advance:2]; }
- (void)didFinish { [self advance:3]; }
- (void)didFailWithError:(NSError *)error { abort(); }
@end

int main(void) {
  @autoreleasepool {
    NSURL *url = [NSURL URLWithString:@"fixture://localhost/test"];
    NSURLResponse *response = [[NSURLResponse alloc] initWithURL:url MIMEType:@"text/plain" expectedContentLength:3 textEncodingName:nil];
    NSData *data = [@"abc" dataUsingEncoding:NSUTF8StringEncoding];
    for (NSUInteger failure = 0; failure <= 3; failure++) {
      SchemeTaskFixture *task = [SchemeTaskFixture new];
      task.failAt = failure;
      if (wry_enki_send_scheme_response(task, response, data) != (failure == 0)) return 10 + failure;
      if (task.step != (failure == 0 ? 3 : failure)) return 20 + failure;
    }
    SchemeTaskFixture *fallback = [SchemeTaskFixture new];
    if (!wry_enki_send_scheme_response(fallback, response, nil) || fallback.step != 3) return 30;
  }
  return 0;
}
