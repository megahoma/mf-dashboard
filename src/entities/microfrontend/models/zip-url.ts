export type ManifestZipRequest = {
  appDir: string;
  hostName: string;
  remoteName: string;
  alias: string;
  manifestUrl: string;
  signal?: AbortSignal;
};
