import SwiftUI
import QuickLook

@main
struct AtomConnectApp: App {
    @StateObject private var model = WebModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            ZStack {
                WebView(model: model).ignoresSafeArea(.container, edges: .all)
                if let err = model.error {
                    VStack(spacing: 16) {
                        Text("Can't reach the server").font(.headline)
                        Text(err).font(.footnote).multilineTextAlignment(.center)
                        Button("Retry") { model.load() }.buttonStyle(.borderedProminent)
                        Button("Server settings") { model.showSettings = true }
                    }.padding().frame(maxWidth: .infinity, maxHeight: .infinity).background(Color(.systemBackground))
                }
            }
            .sheet(isPresented: $model.showSettings) { SettingsView(model: model) }
            .sheet(item: $model.shareFile) { ShareSheet(url: $0.url) }
            .sheet(item: $model.previewFile) { f in QuickLookView(url: f.url) }
            .onOpenURL { url in
                // atomconnect://google?code=<64 hex>: Sign in with Google finished in Safari; hand the code to the page
                if url.scheme == "atomconnect", url.host == "google" {
                    if let code = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "code" })?.value,
                       code.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil {
                        model.web.evaluateJavaScript("window.atomGoogle && window.atomGoogle('\(code)')")
                    }
                    return
                }
                // atomconnect://join/<room>
                let room = url.lastPathComponent
                if url.scheme == "atomconnect", room.range(of: "^[\\w-]{1,64}$", options: .regularExpression) != nil { model.load(room: room) }
            }
            .onChange(of: phase) { UIApplication.shared.isIdleTimerDisabled = ($0 == .active) }
            .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
        }
    }
}

struct SettingsView: View {
    @ObservedObject var model: WebModel
    @Environment(\.dismiss) private var dismiss
    @State private var url = Prefs.clientUrl
    @State private var host = Prefs.signalingHost
    @State private var error: String?

    var body: some View {
        NavigationView {
            Form {
                Section("Web client URL") {
                    TextField("https://…", text: $url).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                }
                Section("Signaling host (optional)") {
                    TextField("empty = client default", text: $host).textInputAutocapitalization(.never).autocorrectionDisabled()
                }
                if let error { Text(error).foregroundColor(.red) }
                Button("Reset to default") { Prefs.reset(); url = Prefs.clientUrl; host = ""; }
            }
            .navigationTitle("Server settings")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        if let e = Prefs.validate(url) { error = e; return }
                        Prefs.clientUrl = url; Prefs.signalingHost = host
                        dismiss(); model.load()
                    }
                }
            }
        }
    }
}

struct ShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController { UIActivityViewController(activityItems: [url], applicationActivities: nil) }
    func updateUIViewController(_ vc: UIActivityViewController, context: Context) {}
}

/// In-app preview of a received file (PDF, Office documents, images, text, audio, video) with Quick Look's own share button.
struct QuickLookView: UIViewControllerRepresentable {
    let url: URL
    @Environment(\.dismiss) private var dismiss
    func makeCoordinator() -> Coordinator { Coordinator(url) }
    func makeUIViewController(context: Context) -> UINavigationController {
        let q = QLPreviewController(); q.dataSource = context.coordinator
        q.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { _ in dismiss() })
        return UINavigationController(rootViewController: q)
    }
    func updateUIViewController(_ vc: UINavigationController, context: Context) {}
    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        let url: URL
        init(_ url: URL) { self.url = url }
        func numberOfPreviewItems(in c: QLPreviewController) -> Int { 1 }
        func previewController(_ c: QLPreviewController, previewItemAt i: Int) -> QLPreviewItem { url as NSURL }
    }
}
