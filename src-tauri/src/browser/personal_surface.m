// An ordinary WKWebView, never a Tauri webview: no IPC, user scripts or agent
// bridge.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

static BOOL webURL(NSURL *u) {
  return u.host.length && ([u.scheme.lowercaseString isEqual:@"https"] ||
                           [u.scheme.lowercaseString isEqual:@"http"]);
}
@interface ENSurface : NSView <WKNavigationDelegate, WKUIDelegate,
                               NSTextFieldDelegate, NSWindowDelegate>
@property(weak) NSWindow *main;
@property(strong) NSWindow *floating;
@property(strong) NSButton *toggle;
@property(strong) NSView *shell;
@property(strong) NSSplitView *split;
@property(strong) WKWebView *page;
@property(strong) NSTextField *address;
@property(strong) NSStackView *tools;
@property(strong) NSLayoutConstraint *width;
@property(strong) NSPopUpButton *tabs;
@property(strong) NSMutableArray<WKWebView *> *pages;
@property(strong) WKWebsiteDataStore *store;
@property(strong) NSPopUpButton *library;
@end
// Own the browser across the instant between removing it from one window and
// attaching it to the other.
static ENSurface *activeSurface;
@implementation ENSurface
- (BOOL)isOpaque {
  return YES;
}
- (void)drawRect:(NSRect)rect {
  [NSColor.windowBackgroundColor setFill];
  NSRectFill(rect);
}
- (NSButton *)button:(NSString *)title action:(SEL)action {
  return [NSButton buttonWithTitle:title target:self action:action];
}
- (instancetype)initWithFrame:(NSRect)rect {
  if (!(self = [super initWithFrame:rect]))
    return nil;
#ifdef ENKI_SURFACE_FIXTURE
  self.store = WKWebsiteDataStore.nonPersistentDataStore;
#else
  if (getenv("ENKI_PROFILE_DIR"))
    self.store = WKWebsiteDataStore.nonPersistentDataStore;
  else if (@available(macOS 14.0, *))
    self.store = [WKWebsiteDataStore
        dataStoreForIdentifier:
            [[NSUUID alloc]
                initWithUUIDString:@"BA26DFB3-0E01-41A7-83A9-312822DB24E1"]];
  else
    return nil;
#endif
  self.pages = [NSMutableArray array];
  self.address = [NSTextField textFieldWithString:@""];
  self.address.placeholderString = @"Адрес сайта";
  self.address.target = self;
  self.address.action = @selector(go:);
  self.address.accessibilityLabel = @"Адрес сайта";
  [self.address
      setContentHuggingPriority:1
                 forOrientation:NSLayoutConstraintOrientationHorizontal];
  self.tabs = [[NSPopUpButton alloc] initWithFrame:NSZeroRect pullsDown:NO];
  self.tabs.target = self;
  self.tabs.action = @selector(selectTab:);
  NSStackView *nav = [NSStackView stackViewWithViews:@[
    [self button:@"Назад" action:@selector(back:)],
    [self button:@"Вперёд" action:@selector(forward:)], self.address,
    [self button:@"Обновить" action:@selector(reload:)]
  ]];
  self.toggle = [self button:@"В окно" action:@selector(move:)];
  self.tools = [NSStackView stackViewWithViews:@[
    self.toggle, self.tabs, [self button:@"+" action:@selector(newTab:)],
    (self.library = [[NSPopUpButton alloc] initWithFrame:NSZeroRect
                                               pullsDown:YES]),
    [self button:@"Закрыть" action:@selector(exit:)],
    [self button:@"Закрыть вкладку" action:@selector(closeTab:)],
    [self button:@"−" action:@selector(smaller:)],
    [self button:@"100%" action:@selector(reset:)],
    [self button:@"+%" action:@selector(larger:)],
    [self button:@"390 px" action:@selector(narrow:)]
  ]];
  [self refreshLibrary];
  NSScrollView *toolbar = [NSScrollView new];
  toolbar.drawsBackground = NO;
  toolbar.hasHorizontalScroller = YES;
  toolbar.autohidesScrollers = YES;
  toolbar.documentView = self.tools;
  self.tools.frame = NSMakeRect(0, 0, self.tools.fittingSize.width, 32);
  toolbar.translatesAutoresizingMaskIntoConstraints = NO;
  [self addSubview:toolbar];
  [NSLayoutConstraint activateConstraints:@[
    [toolbar.leadingAnchor constraintEqualToAnchor:self.leadingAnchor],
    [toolbar.trailingAnchor constraintEqualToAnchor:self.trailingAnchor],
    [toolbar.topAnchor constraintEqualToAnchor:self.topAnchor constant:4],
    [toolbar.heightAnchor constraintEqualToConstant:38]
  ]];
  for (NSStackView *row in @[ nav ]) {
    row.translatesAutoresizingMaskIntoConstraints = NO;
    [self addSubview:row];
    [row.leadingAnchor constraintEqualToAnchor:self.leadingAnchor constant:8]
        .active = YES;
  }

  [nav.topAnchor constraintEqualToAnchor:toolbar.bottomAnchor constant:6]
      .active = YES;
  [nav.trailingAnchor constraintEqualToAnchor:self.trailingAnchor constant:-8]
      .active = YES;
  [self newTab:nil];
  return self;
}
- (void)newTab:(id)sender {
  if (self.pages.count >= 16) {
    NSBeep();
    return;
  }
  WKWebViewConfiguration *cfg = [WKWebViewConfiguration new];
  cfg.websiteDataStore = self.store;
  WKWebView *p = [[WKWebView alloc] initWithFrame:NSZeroRect configuration:cfg];
  p.navigationDelegate = self;
  p.UIDelegate = self;
  p.allowsMagnification = YES;
  if (@available(macOS 13.3, *))
    p.inspectable = YES;
  [self.pages addObject:p];
  [self.tabs
      addItemWithTitle:[NSString
                           stringWithFormat:@"Вкладка %lu",
                                            (unsigned long)self.pages.count]];
  [self.tabs selectItemAtIndex:self.pages.count - 1];
  [self selectTab:nil];
}
- (void)selectTab:(id)sender {
  self.width.active = NO;
  [self.page removeFromSuperview];
  self.page = self.pages[self.tabs.indexOfSelectedItem];
  WKWebView *p = self.page;
  p.translatesAutoresizingMaskIntoConstraints = NO;
  [self addSubview:p];
  [NSLayoutConstraint activateConstraints:@[
    [p.centerXAnchor constraintEqualToAnchor:self.centerXAnchor],
    [p.topAnchor constraintEqualToAnchor:self.address.bottomAnchor constant:8],
    [p.bottomAnchor constraintEqualToAnchor:self.bottomAnchor],
    [p.widthAnchor constraintLessThanOrEqualToAnchor:self.widthAnchor]
  ]];
  self.width = [p.widthAnchor constraintEqualToAnchor:self.widthAnchor];
  self.width.active = YES;
  self.address.stringValue = p.URL.absoluteString ?: @"";
}
- (void)refreshLibrary {
  NSMenu *m = [NSMenu new];
  [m addItemWithTitle:@"Библиотека" action:nil keyEquivalent:@""];
  for (NSArray *entry in @[
         @[ @"Добавить страницу в закладки", @"bookmark:" ],
         @[ @"Удалить cookies этого сайта…", @"clearSite:" ],
         @[ @"Системные пароли", @"passwords:" ]
       ]) {
    NSMenuItem *item = [m addItemWithTitle:entry[0]
                                    action:NSSelectorFromString(entry[1])
                             keyEquivalent:@""];
    item.target = self;
  }
  NSArray *items = !self.store.persistent
                       ? @[]
                       : [NSUserDefaults.standardUserDefaults
                             stringArrayForKey:@"EnkiPersonalBookmarks"];
  if (items.count)
    [m addItem:NSMenuItem.separatorItem];
  for (NSString *s in items) {
    NSMenuItem *item = [m addItemWithTitle:s
                                    action:@selector(openBookmark:)
                             keyEquivalent:@""];
    item.target = self;
    item.representedObject = s;
  }
  self.library.menu = m;
}
- (void)bookmark:(id)sender {
  if (!self.store.persistent) {
    NSBeep();
    return;
  }
  NSURL *url = self.page.URL;
  if (!webURL(url) || url.user.length || url.password.length) {
    NSBeep();
    return;
  }
  NSMutableArray *items =
      [[NSUserDefaults.standardUserDefaults
          stringArrayForKey:@"EnkiPersonalBookmarks"] mutableCopy]
          ?: [NSMutableArray array];
  if (![items containsObject:url.absoluteString] && items.count < 100) {
    [items addObject:url.absoluteString];
    [NSUserDefaults.standardUserDefaults setObject:items
                                            forKey:@"EnkiPersonalBookmarks"];
    [self refreshLibrary];
  }
}
- (void)openBookmark:(NSMenuItem *)item {
  self.address.stringValue = item.representedObject;
  [self go:nil];
}
- (void)passwords:(id)sender {
  if (![NSWorkspace.sharedWorkspace
          openURL:[NSURL
                      fileURLWithPath:@"/System/Applications/Passwords.app"]])
    NSBeep();
}
- (void)clearSite:(id)sender {
  NSString *host = self.page.URL.host.lowercaseString;
  if (!host.length)
    return;
  NSAlert *alert = [NSAlert new];
  alert.messageText =
      [NSString stringWithFormat:@"Удалить cookies домена %@?", host];
  alert.informativeText = @"Удаляются только cookies с точно таким доменом в "
                          @"личном браузере. Вход на сайт может завершиться.";
  [alert addButtonWithTitle:@"Отмена"];
  [alert addButtonWithTitle:@"Удалить"];
  WKHTTPCookieStore *jar = self.store.httpCookieStore;
  [alert beginSheetModalForWindow:self.window
                completionHandler:^(NSModalResponse response) {
                  if (response != NSAlertSecondButtonReturn)
                    return;
                  [jar getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
                    for (NSHTTPCookie *c in cookies) {
                      NSString *d = c.domain.lowercaseString;
                      if ([d hasPrefix:@"."])
                        d = [d substringFromIndex:1];
                      if ([d isEqual:host])
                        [jar deleteCookie:c completionHandler:nil];
                    }
                  }];
                }];
}
- (void)closeTab:(id)sender {
  NSInteger i = self.tabs.indexOfSelectedItem;
  [self.page stopLoading];
  [self.pages removeObjectAtIndex:i];
  [self.tabs removeItemAtIndex:i];
  if (!self.pages.count)
    [self newTab:nil];
  else
    [self selectTab:nil];
}
- (void)go:(id)sender {
  NSString *s = [self.address.stringValue
      stringByTrimmingCharactersInSet:NSCharacterSet
                                          .whitespaceAndNewlineCharacterSet];
  NSURL *u = [NSURL URLWithString:s];
  if (!u.scheme)
    u = [NSURL URLWithString:[@"https://" stringByAppendingString:s]];
  if (!webURL(u)) {
    NSBeep();
    return;
  }
  [self.page loadRequest:[NSURLRequest requestWithURL:u]];
}
- (void)webView:(WKWebView *)p
    decidePolicyForNavigationAction:(WKNavigationAction *)a
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
  decide(webURL(a.request.URL) ? WKNavigationActionPolicyAllow
                               : WKNavigationActionPolicyCancel);
}
- (WKWebView *)webView:(WKWebView *)p
    createWebViewWithConfiguration:(WKWebViewConfiguration *)cfg
               forNavigationAction:(WKNavigationAction *)a
                    windowFeatures:(WKWindowFeatures *)features {
  if (!a.targetFrame && a.navigationType == WKNavigationTypeLinkActivated &&
      webURL(a.request.URL) && self.pages.count < 16) {
    [self newTab:nil];
    [self.page loadRequest:a.request];
  }
  return nil;
}
- (void)webView:(WKWebView *)p didCommitNavigation:(WKNavigation *)n {
  if (p == self.page)
    self.address.stringValue = p.URL.absoluteString ?: @"";
}
- (void)webView:(WKWebView *)p didFinishNavigation:(WKNavigation *)n {
  NSUInteger i = [self.pages indexOfObject:p];
  if (i != NSNotFound) {
    NSString *s = p.URL.host ?: @"Вкладка";
    [self.tabs itemAtIndex:i].title = [s substringToIndex:MIN(s.length, 32)];
  }
}
- (void)back:(id)s {
  [self.page goBack];
}
- (void)forward:(id)s {
  [self.page goForward];
}
- (void)reload:(id)s {
  [self.page reload];
}
- (void)smaller:(id)s {
  self.page.pageZoom = MAX(.5, self.page.pageZoom - .25);
}
- (void)larger:(id)s {
  self.page.pageZoom = MIN(3, self.page.pageZoom + .25);
}
- (void)reset:(id)s {
  self.page.pageZoom = 1;
}
- (void)narrow:(id)s {
  BOOL full = self.width.secondItem != nil;
  self.width.active = NO;
  self.width =
      full ? [self.page.widthAnchor constraintEqualToConstant:390]
           : [self.page.widthAnchor constraintEqualToAnchor:self.widthAnchor];
  self.width.priority = 999;
  self.width.active = YES;
}
- (void)dock {
  NSWindow *main = self.main;
  if (!main)
    return;
  self.shell = main.contentView;
  self.split = [[NSSplitView alloc] initWithFrame:self.shell.bounds];
  self.split.vertical = YES;
  self.split.dividerStyle = NSSplitViewDividerStyleThin;
  main.contentView = self.split;
  [self.split addArrangedSubview:self.shell];
  [self.split addArrangedSubview:self];
  [self.split adjustSubviews];
  [self.split setPosition:NSWidth(self.split.bounds) * .54 ofDividerAtIndex:0];
  self.toggle.title = @"В окно";
  [main makeFirstResponder:self.address];
}
- (void)unDock {
  if (!self.split)
    return;
  [self removeFromSuperview];
  [self.shell removeFromSuperview];
  self.main.contentView = self.shell;
  self.split = nil;
  self.shell = nil;
}
- (void)move:(id)sender {
  if (self.floating) {
    NSWindow *w = self.floating;
    w.delegate = nil;
    w.contentView = nil;
    self.floating = nil;
    [w close];
    [self dock];
    return;
  }
  [self unDock];
  self.floating = [[NSWindow alloc]
      initWithContentRect:NSMakeRect(80, 100, 920, 700)
                styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                           NSWindowStyleMaskResizable |
                           NSWindowStyleMaskMiniaturizable)
                  backing:NSBackingStoreBuffered
                    defer:NO];
  self.floating.releasedWhenClosed = NO;
  self.floating.delegate = self;
  self.floating.title = @"Личный браузер Enki";
  self.floating.contentView = self;
  self.toggle.title = @"В панель";
  [self.floating makeKeyAndOrderFront:nil];
}
- (BOOL)windowShouldClose:(NSWindow *)sender {
  [self move:nil];
  return NO;
}
- (void)exit:(id)s {
  if (self.floating)
    [self move:nil];
  for (WKWebView *p in self.pages) {
    [p stopLoading];
    p.navigationDelegate = nil;
  }
  [self unDock];
  if (activeSurface == self)
    activeSurface = nil;
}
@end
int enki_open_surface(void *ptr) {
  ENSurface *active = activeSurface;
  NSWindow *window = (__bridge NSWindow *)ptr;
  if (!window.contentView)
    return 0;
  if (active) {
    if (active.floating)
      [active.floating makeKeyAndOrderFront:nil];
    return 1;
  }
  ENSurface *v = [[ENSurface alloc] initWithFrame:window.contentView.bounds];
  if (!v)
    return 0;
  activeSurface = v;
  v.main = window;
  [v dock];
  return 1;
}
