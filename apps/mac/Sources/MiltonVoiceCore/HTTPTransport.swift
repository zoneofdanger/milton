import Foundation

/// One HTTP exchange. The app uses `URLSessionTransport`; tests use an in-process fake, so
/// `swift test` never reaches a real server.
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionTransport: HTTPTransport {
    private let session: URLSession

    public init(timeout: TimeInterval = 60) {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = timeout
        cfg.httpCookieStorage = nil
        cfg.urlCache = nil
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: cfg)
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
