import SwiftUI
import WebKit
import AVFoundation
import UserNotifications
import Photos
import QuickLook

struct SharedFile: Identifiable { let id = UUID(); let url: URL }

final class WebModel: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    @Published var error: String?
    @Published var showSettings = false
    @Published var shareFile: SharedFile?
    @Published var previewFile: SharedFile?
    @Published var theme = Theme.saved
    let web: WKWebView

    private static let downloadHook = """
    (function(){ if (window.__atomDl) return; window.__atomDl = 1;
    document.addEventListener('click', function(e){
      var a = e.target.closest && e.target.closest('a[download]');
      if (!a || a.href.indexOf('blob:') !== 0) return;
      e.preventDefault(); e.stopPropagation();
      fetch(a.href).then(function(r){ return r.blob(); }).then(function(b){
        var fr = new FileReader();
        fr.onload = function(){ window.webkit.messageHandlers.save.postMessage({name: a.download || 'file', mime: b.type || '', data: String(fr.result).split(',')[1] || ''}); };
        fr.readAsDataURL(b);
      });
    }, true); })();
    """


    /// iPhone layout tweaks injected into the hosted client (no web deploy needed): no screen share (header and call bar come from the web client).
    private static let iosCSS = """
    @media (max-width:800px) {
      #screen { display:none !important; }
      body { overscroll-behavior:none; }
    }
    /* iOS zooms the page when a field under 16px gets focus, which pushes dialogs off screen */
    input, select, textarea { font-size:16px !important; }
    input[type=checkbox], input[type=radio], input[type=range] { font-size:inherit !important; }
    """
    /// Keep the page at 1x: no focus zoom, no pinch zoom (this is an app shell).
    private static let noZoomScript = """
    (function(){var m=document.querySelector('meta[name=viewport]');if(!m){m=document.createElement('meta');m.name='viewport';document.head.appendChild(m);}
    m.content='width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover';})();
    """
    private static var cssScript: String {
        let js = "var s=document.createElement('style');s.textContent=`" + iosCSS + "`;(document.head||document.documentElement).appendChild(s);"
        return js
    }

    override init() {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.allowsPictureInPictureMediaPlayback = true
        cfg.applicationNameForUserAgent = "AtomConnectiOS/" + ((Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "1.0")
        web = WKWebView(frame: .zero, configuration: cfg)
        super.init()
        cfg.userContentController.add(self, name: "save")
        cfg.userContentController.add(self, name: "atom")
        cfg.userContentController.addUserScript(WKUserScript(source: Self.cssScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        cfg.userContentController.addUserScript(WKUserScript(source: Self.noZoomScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        cfg.userContentController.addUserScript(WKUserScript(source: Self.downloadHook, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        web.isOpaque = false // no white flash before the page paints
        paintBackground()
        if #available(iOS 16.4, *) { web.isInspectable = true }
        try? AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .videoChat, options: [.defaultToSpeaker, .allowBluetooth])
        try? AVAudioSession.sharedInstance().setActive(true)
        UNUserNotificationCenter.current().delegate = self
        // After the keyboard closes iOS can leave the page scrolled, which pushes bottom sheets off screen.
        NotificationCenter.default.addObserver(forName: UIResponder.keyboardDidHideNotification, object: nil, queue: .main) { [weak self] _ in
            self?.web.scrollView.setContentOffset(.zero, animated: false)
            self?.web.evaluateJavaScript("window.scrollTo(0,0)")
        }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { _, _ in }
        load()
    }

    /// The color behind the page, from the scheme chosen on it.
    private func paintBackground() {
        web.backgroundColor = theme.ui(\.bg)
        web.scrollView.backgroundColor = theme.ui(\.bg)
    }

    func setTheme(_ t: Theme) {
        guard t != theme else { return }
        theme = t
        t.save()
        paintBackground()
        t.applyStyle()
    }

    func load(room: String? = nil) {
        error = nil
        guard let u = Prefs.targetUrl(room: room) else { error = "Invalid server URL"; return }
        web.load(URLRequest(url: u))
    }

    // MARK: navigation
    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { error = e.localizedDescription }
    func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { error = e.localizedDescription }
    func webView(_ w: WKWebView, didFinish n: WKNavigation!) { error = nil }

    /// Links in chat messages open in a new tab (target=_blank); WKWebView ignores those unless we hand them to the system.
    func webView(_ w: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let u = action.request.url, u.scheme == "https" || u.scheme == "http" { UIApplication.shared.open(u) }
        return nil
    }

    func webView(_ w: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let u = action.request.url else { return decisionHandler(.cancel) }
        let isWeb = u.scheme == "https" || u.scheme == "http"
        if !isWeb || u.host != URL(string: Prefs.clientUrl)?.host {
            if u.scheme != "blob" && u.scheme != "about" { UIApplication.shared.open(u) ; return decisionHandler(.cancel) }
        }
        decisionHandler(.allow)
    }

    func webView(_ w: WKWebView, decidePolicyFor resp: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if resp.isForMainFrame, let h = resp.response as? HTTPURLResponse, h.statusCode >= 400 { error = "HTTP \(h.statusCode)" }
        decisionHandler(.allow)
    }

    // MARK: camera / mic: only for the configured host
    @available(iOS 15.0, *)
    func webView(_ w: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame f: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(origin.host == URL(string: Prefs.clientUrl)?.host ? .grant : .deny)
    }

    // MARK: file save
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        if m.name == "atom", let b = m.body as? [String: Any] { return handleAtom(b) }
        guard let b = m.body as? [String: Any], let data = Data(base64Encoded: (b["data"] as? String) ?? "") else { return }
        var name = ((b["name"] as? String) ?? "file").components(separatedBy: CharacterSet(charactersIn: "/\\:")).last ?? "file"
        name = name.trimmingCharacters(in: .whitespaces); if name.isEmpty || name.hasPrefix(".") { name = "file" }
        // action: "photo" = Photos, "open" = Quick Look, anything else (the old blob: download hook sends none) = share sheet / Save to Files
        switch (b["action"] as? String) ?? "share" {
        case "photo": savePhoto(data, name)
        case "open": if let url = writeTemp(data, name) { DispatchQueue.main.async { self.previewFile = SharedFile(url: url) } }
        default: if let url = writeTemp(data, name) { DispatchQueue.main.async { self.shareFile = SharedFile(url: url) } }
        }
    }

    /// One folder per file so equal names never collide and Quick Look / the share sheet show the real name.
    private func writeTemp(_ data: Data, _ name: String) -> URL? {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        do { try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true); let url = dir.appendingPathComponent(name); try data.write(to: url); return url }
        catch { toast("Could not prepare the file", "info"); return nil }
    }

    /// Add-only access: the app can put an image into Photos but never reads the library.
    private func savePhoto(_ data: Data, _ name: String) {
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { st in
            guard st == .authorized || st == .limited else { return self.toast("Allow Photos access in Settings to save images", "info") }
            PHPhotoLibrary.shared().performChanges({
                let req = PHAssetCreationRequest.forAsset(), opt = PHAssetResourceCreationOptions()
                opt.originalFilename = name
                req.addResource(with: .photo, data: data, options: opt)
            }) { ok, _ in self.toast(ok ? "Saved to Photos" : "Could not save the image", ok ? "ok" : "info") }
        }
    }

    /// Shows a message in the web page's own toast.
    func toast(_ text: String, _ kind: String) {
        DispatchQueue.main.async { self.web.evaluateJavaScript("window.atomToast&&atomToast('\(text.replacingOccurrences(of: "'", with: "\\'"))','\(kind)')") }
    }
}

struct WebView: UIViewRepresentable {
    let model: WebModel
    func makeUIView(context: Context) -> WKWebView { model.web }
    func updateUIView(_ v: WKWebView, context: Context) {}
}

// MARK: messages: badge + local notifications (the web client posts these through window.webkit.messageHandlers.atom)
extension WebModel {
    func handleAtom(_ b: [String: Any]) {
        switch b["type"] as? String {
        case "theme":
            if let t = Theme.from(b["theme"]) { DispatchQueue.main.async { self.setTheme(t) } }
        case "badge":
            let n = (b["count"] as? Int) ?? 0
            DispatchQueue.main.async {
                if #available(iOS 16.0, *) { UNUserNotificationCenter.current().setBadgeCount(n) { _ in } }
                else { UIApplication.shared.applicationIconBadgeNumber = n }
            }
        case "notify":
            let c = UNMutableNotificationContent()
            c.title = (b["title"] as? String) ?? "AtomConnect"
            c.body = (b["body"] as? String) ?? ""
            c.sound = .default
            c.userInfo = ["peer": (b["peer"] as? String) ?? ""]
            c.threadIdentifier = (b["peer"] as? String) ?? ""
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil))
        default: break
        }
    }

    /// Tapping a notification opens that chat.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive r: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        if let peer = r.notification.request.content.userInfo["peer"] as? String, peer.range(of: "^[0-9A-Za-z]{10}$", options: .regularExpression) != nil {
            web.evaluateJavaScript("window.atomOpenChat && window.atomOpenChat('\(peer)')")
        }
        done()
    }
    /// The page already decides when to notify (only when the app is not in front), so show whatever arrives.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent n: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .sound, .badge])
    }
}
