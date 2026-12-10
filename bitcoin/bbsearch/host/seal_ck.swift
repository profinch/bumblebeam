// seal back end on macOS: Apple's CryptoKit (P-256 ECDH, AES-256-GCM), the system's own crypto, so the Mac build links
// no OpenSSL. Called from seal_apple.cpp through these C entry points.
import CryptoKit
import Foundation

// peer: 65-byte uncompressed P-256 point; writes our fresh public key (65 bytes) and the shared x (32 bytes); 0 on success
@_cdecl("bb_ck_ecdh_p256")
public func bb_ck_ecdh_p256(_ peer: UnsafePointer<UInt8>, _ mine: UnsafeMutablePointer<UInt8>,
                            _ shared: UnsafeMutablePointer<UInt8>) -> Int32 {
    guard let them = try? P256.KeyAgreement.PublicKey(x963Representation: Data(bytes: peer, count: 65)) else { return 1 }
    let me = P256.KeyAgreement.PrivateKey()
    guard let s = try? me.sharedSecretFromKeyAgreement(with: them) else { return 2 }
    let pub = me.publicKey.x963Representation
    guard pub.count == 65 else { return 3 }
    pub.copyBytes(to: mine, count: 65)
    let sb = s.withUnsafeBytes { Data($0) }
    guard sb.count == 32 else { return 4 }
    sb.copyBytes(to: shared, count: 32)
    return 0
}

// enc 1: out = ciphertext || tag (len + 16 bytes); enc 0: in = ciphertext || tag, out = plaintext (len - 16 bytes)
@_cdecl("bb_ck_aes256gcm")
public func bb_ck_aes256gcm(_ enc: Int32, _ key: UnsafePointer<UInt8>, _ iv: UnsafePointer<UInt8>,
                            _ aad: UnsafePointer<UInt8>?, _ aadLen: Int, _ input: UnsafePointer<UInt8>?, _ len: Int,
                            _ out: UnsafeMutablePointer<UInt8>?) -> Int32 {
    let k = SymmetricKey(data: Data(bytes: key, count: 32))
    guard let nonce = try? AES.GCM.Nonce(data: Data(bytes: iv, count: 12)) else { return 1 }
    let a = aad.map { Data(bytes: $0, count: aadLen) } ?? Data()
    let data = input.map { Data(bytes: $0, count: len) } ?? Data()
    if enc != 0 {
        guard let box = try? AES.GCM.seal(data, using: k, nonce: nonce, authenticating: a) else { return 2 }
        let o = box.ciphertext + box.tag
        if let out = out { o.copyBytes(to: out, count: o.count) }
        return 0
    }
    guard len >= 16 else { return 3 }
    guard let box = try? AES.GCM.SealedBox(nonce: nonce, ciphertext: data.prefix(len - 16), tag: data.suffix(16)),
          let plain = try? AES.GCM.open(box, using: k, authenticating: a) else { return 4 }
    if let out = out { plain.copyBytes(to: out, count: plain.count) }
    return 0
}
