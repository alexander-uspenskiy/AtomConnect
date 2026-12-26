import Foundation

/// Server settings; mirrors android Prefs.kt.
enum Prefs {
    static let defaultURL = "https://atomconnect-client.atomhealth.workers.dev"
    private static let d = UserDefaults.standard

    static var clientUrl: String {
        get { d.string(forKey: "clientUrl") ?? defaultURL }
        set { d.set(newValue.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "/")), forKey: "clientUrl") }
    }
    static var signalingHost: String {
        get { d.string(forKey: "signalingHost") ?? "" }
        set { d.set(newValue.trimmingCharacters(in: .whitespaces), forKey: "signalingHost") }
    }
    static func reset() { d.removeObject(forKey: "clientUrl"); d.removeObject(forKey: "signalingHost") }

    static func targetUrl(room: String? = nil) -> URL? {
        guard var c = URLComponents(string: clientUrl) else { return nil }
        if !signalingHost.isEmpty { c.queryItems = [URLQueryItem(name: "server", value: signalingHost)] }
        if let room, !room.isEmpty { c.fragment = room }
        return c.url
    }

    /// Error message, or nil when acceptable.
    static func validate(_ s: String) -> String? {
        guard let u = URL(string: s.trimmingCharacters(in: .whitespaces)), u.scheme == "https" else {
            return "URL must start with https:// (camera and mic need a secure origin)" }
        if (u.host ?? "").isEmpty { return "URL has no host" }
        return nil
    }
}
