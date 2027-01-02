export interface AndroidUpdateManifest {
  schemaVersion: 1;
  package: string;
  versionCode: number;
  versionName: string;
  releaseNotes: string;
  publishedAt: string;
  apk: {
    fileName: string;
    size: number;
    sha256: string;
    downloadUrl: string;
    mirrorUrl: string;
  };
  signing: {
    certificateSha256: string;
    signatureAlgorithms: string[];
  };
}
