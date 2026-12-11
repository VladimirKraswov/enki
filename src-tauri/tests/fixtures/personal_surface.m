// Disposable macOS acceptance. No requests to external origins, no credentials.
#define ENKI_SURFACE_FIXTURE 1
#import "../../src/browser/personal_surface.m"
static NSString *js(WKWebView *p, NSString *source) {
  __block id value;
  __block BOOL done = NO;
  [p evaluateJavaScript:source
      completionHandler:^(id r, NSError *e) {
        value = r;
        done = YES;
      }];
  NSDate *until = [NSDate dateWithTimeIntervalSinceNow:3];
  while (!done && until.timeIntervalSinceNow > 0)
    [NSRunLoop.currentRunLoop
        runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.01]];
  return [value description];
}
int main() {
  @autoreleasepool {
    [NSApplication sharedApplication];
    NSWindow *w =
        [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1200, 740)
                                    styleMask:NSWindowStyleMaskTitled
                                      backing:NSBackingStoreBuffered
                                        defer:NO];
    w.releasedWhenClosed = NO;
    NSView *shell = w.contentView;
    ENSurface *surface = [[ENSurface alloc] initWithFrame:w.contentView.bounds];
    if (!surface)
      return 1;
    surface.main = w;
    [surface dock];
    [w orderFront:nil];
    WKWebView *tab = surface.page;
    [tab loadHTMLString:@"<input id='field'><div style='height:5000px'></div>"
                baseURL:[NSURL URLWithString:@"https://fixture.invalid/"]];
    NSDate *until = [NSDate dateWithTimeIntervalSinceNow:6];
    while (![[js(tab, @"document.readyState==='complete' && "
                      @"!!document.querySelector('input')") description]
               isEqual:@"1"] &&
           until.timeIntervalSinceNow > 0)
      [NSRunLoop.currentRunLoop
          runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.02]];
    if (![js(tab, @"field.value='not-saved';window.scrollTo(0,480);window."
                  @"marker=37;[field.value,scrollY,marker].join(':')")
            isEqual:@"not-saved:480:37"])
      return 2;
    for (int i = 0; i < 2; i++) {
      [surface move:nil];
      if (surface.page != tab ||
          ![js(tab, @"[field.value,scrollY,marker].join(':')")
              isEqual:@"not-saved:480:37"])
        return 3;
      if (i == 0 &&
          (w.contentView != shell || surface.window != surface.floating))
        return 4;
    }
    if (surface.window != w || surface.frame.origin.x <= 0)
      return 5;
    [surface newTab:nil];
    if (surface.pages.count != 2)
      return 7;
    [surface.tabs selectItemAtIndex:0];
    [surface selectTab:nil];
    if (surface.page != tab || ![js(tab, @"field.value") isEqual:@"not-saved"])
      return 8;
    [surface narrow:nil];
    [surface layoutSubtreeIfNeeded];
    if (fabs(tab.frame.size.width - 390) > 1)
      return 9;
    [surface larger:nil];
    if (tab.pageZoom != 1.25)
      return 10;
    if (![js(tab, @"typeof window.__TAURI_INTERNALS__") isEqual:@"undefined"])
      return 11;
    if (getenv("ENKI_SURFACE_TEST_MP4")) {
      NSData *clip =
          [NSData dataWithContentsOfFile:@(getenv("ENKI_SURFACE_TEST_MP4"))];
      NSString *script = [NSString
          stringWithFormat:
              @"let "
              @"movie=document.createElement('video');movie.muted=true;movie."
              @"playsInline=true;movie.controls=true;movie.width=200;document."
              @"body.prepend(movie);movie.src='data:video/"
              @"mp4;base64,%@';movie.play().catch(()=>{});'start'",
              [clip base64EncodedStringWithOptions:0]];
      js(tab, script);
      NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
      BOOL played = NO;
      do {
        played = [js(tab, @"movie.videoWidth===160 && movie.currentTime>0.05")
            isEqual:@"1"];
        if (!played)
          [NSRunLoop.currentRunLoop
              runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.05]];
      } while (!played && deadline.timeIntervalSinceNow > 0);
      if (!played)
        return 13;
      puts("WKWebView decoded and played the synthetic muted MP4");
    }
    if (!tab.inspectable)
      return 12;
    NSBitmapImageRep *rep = [w.contentView
        bitmapImageRepForCachingDisplayInRect:w.contentView.bounds];
    [w.contentView cacheDisplayInRect:w.contentView.bounds
                     toBitmapImageRep:rep];
    if (getenv("ENKI_SURFACE_TEST_PNG"))
      [[rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}]
          writeToFile:@(getenv("ENKI_SURFACE_TEST_PNG"))
           atomically:YES];
    [surface exit:nil];
    if (w.contentView != shell)
      return 6;
    puts("live WebKit: dock -> window -> right panel retained DOM, scroll, "
         "page instance; main content restored");
    return 0;
  }
}
