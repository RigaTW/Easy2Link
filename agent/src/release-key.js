// 自動更新清單的簽章公鑰（Ed25519，SPKI DER，base64）。
// 只有用對應私鑰（windows/release-key.pem，不公開）簽過的新版才會被安裝。
// 自己打包（fork）時：沒有 release-key.pem 的話，windows/sign-manifest.mjs 會產生一組新的金鑰並改寫這個檔案，
// 你的版本就只會接受你自己簽的更新，跟官方版本互不相通。
export const RELEASE_PUBKEY = 'MCowBQYDK2VwAyEAB0EjbVdCTRvSNIOgLChvVRQsW9JbpEFOy8rD93TaNmo=';
