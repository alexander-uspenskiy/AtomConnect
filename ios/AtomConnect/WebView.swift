import SwiftUI
import WebKit
import AVFoundation

struct SharedFile: Identifiable { let id = UUID(); let url: URL }

final class WebModel: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    @Published var error: String?
    @Published var showSettings = false
    @Published var shareFile: SharedFile?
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


    /// iPhone layout tweaks injected into the hosted client (no web deploy needed): one-row header, call bar that fits, no screen share.
    private static let iosCSS = """
    @media (max-width:800px) {
      header { flex-wrap:nowrap !important; gap:6px !important; padding:8px 10px !important; }
      header h1 { display:none !important; }
      #room { flex:1 1 0 !important; min-width:0 !important; font-size:16px !important; padding:0 14px !important; height:40px !important; box-sizing:border-box !important; }
      #join { flex:none !important; padding:0 16px !important; height:40px !important; min-height:0 !important; }
      #linkBtn, #ctBtn, #idBtn, #theme { flex:none !important; width:40px !important; height:40px !important; min-height:0 !important; min-width:0 !important; padding:0 !important; box-sizing:border-box !important; justify-content:center; border-radius:50% !important; }
      #linkBtn .tl, #ctBtn .tl, #idBtn .tl, #theme .tl { display:none !important; }
      #screen { display:none !important; }
      .controls { gap:6px !important; padding:8px 10px !important; flex-wrap:nowrap !important; }
      .rbtn { width:42px !important; height:42px !important; }
      .rbtn.leave { width:56px !important; }
      body { overscroll-behavior:none; }
    }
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
        cfg.applicationNameForUserAgent = "AtomConnectiOS/1.0"
        web = WKWebView(frame: .zero, configuration: cfg)
        super.init()
        cfg.userContentController.add(self, name: "save")
        cfg.userContentController.addUserScript(WKUserScript(source: Self.cssScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        cfg.userContentController.addUserScript(WKUserScript(source: Self.downloadHook, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        if #available(iOS 16.4, *) { web.isInspectable = true }
        try? AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .videoChat, options: [.defaultToSpeaker, .allowBluetooth])
        try? AVAudioSession.sharedInstance().setActive(true)
        load()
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
        guard let b = m.body as? [String: Any], let data = Data(base64Encoded: (b["data"] as? String) ?? "") else { return }
        var name = ((b["name"] as? String) ?? "file").components(separatedBy: CharacterSet(charactersIn: "/\\:")).last ?? "file"
        name = name.trimmingCharacters(in: .whitespaces); if name.isEmpty || name.hasPrefix(".") { name = "file" }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(name)
        do { try data.write(to: url); DispatchQueue.main.async { self.shareFile = SharedFile(url: url) } } catch {}
    }
}

struct WebView: UIViewRepresentable {
    let model: WebModel
    func makeUIView(context: Context) -> WKWebView { model.web }
    func updateUIView(_ v: WKWebView, context: Context) {}
}
