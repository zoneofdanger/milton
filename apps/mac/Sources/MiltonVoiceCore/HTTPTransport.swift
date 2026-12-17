import Foundation

/// One HTTP exchange. The app uses `URLSessionTransport`; tests use an in-process fake, so
/// `swift test` never reaches a real server.
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

/// Refuses every HTTP redirect: the 3xx answer itself comes back to the caller, so a bearer
/// token or recorded audio is never sent on to another host.
public final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                           newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

public struct URLSessionTransport: HTTPTransport {
    private let session: URLSession

    public init(timeout: TimeInterval = 60) {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = timeout
        cfg.httpCookieStorage = nil
        cfg.urlCache = nil
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: cfg, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response): (Data, URLResponse)
        if let body = request.httpBody, request.httpMethod == "PUT" {
            var r = request
            r.httpBody = nil
            (data, response) = try await session.upload(for: r, from: body)
        } else {
            (data, response) = try await session.data(for: request)
        }
        guard let http = response as? HTTPURLResponse else { throw VoiceError.http("not an HTTP response") }
        return (data, http)
    }
}

/// Which hosts the app may send a token or audio to. A release build sends the token only to
/// the default voice API and audio only under Cloud Storage's resumable upload prefix; a
/// debug build may be pointed at another Milton host or at loopback HTTP.
public enum VoiceEndpoints {
    public static let defaultBaseURL = URL(string: "https://voice.meetmilton.com")!
    /// Every resumable upload session URL the voice API hands out starts with this.
    public static let uploadPrefix = "https://storage.googleapis.com/upload/storage/v1/b/"

    /// Whether this build honours a configured voice API address: a debug build only, so no
    /// setting can send a release build's requests, with the person's token, anywhere else.
    public static var configurableByBuild: Bool {
        #if DEBUG
        true
        #else
        false
        #endif
    }

    public static func isLoopbackHTTP(_ url: URL) -> Bool {
        url.scheme == "http" && ["127.0.0.1", "localhost"].contains(url.host ?? "") && url.user == nil && url.password == nil
    }

    /// HTTPS on `meetmilton.com` or a subdomain, with no credentials in the URL.
    public static func isMiltonHTTPS(_ url: URL) -> Bool {
        guard url.scheme == "https", url.user == nil, url.password == nil, let host = url.host?.lowercased() else { return false }
        return host == "meetmilton.com" || host.hasSuffix(".meetmilton.com")
    }

    /// The voice API base URL. A debug build uses a configured value (UserDefaults
    /// `voiceAPIBaseURL`) that is HTTPS on Milton's domain or loopback HTTP; anything else,
    /// and every value in a release build, gives the default.
    public static func baseURL(configured: String?, debugBuild: Bool = configurableByBuild) -> URL {
        guard debugBuild, let s = configured, let url = URL(string: s), url.query == nil, url.fragment == nil,
              isMiltonHTTPS(url) || isLoopbackHTTP(url) else { return defaultBaseURL }
        return url
    }

    /// A Cloud Storage resumable session URL (or, when allowed, a loopback mock).
    public static func isAllowedUploadURL(_ url: URL, allowLoopback: Bool = false) -> Bool {
        if allowLoopback && isLoopbackHTTP(url) { return true }
        return url.host == "storage.googleapis.com" && url.user == nil && url.password == nil
            && url.absoluteString.hasPrefix(uploadPrefix)
    }
}
