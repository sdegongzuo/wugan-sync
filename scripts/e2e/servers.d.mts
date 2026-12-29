export interface S3ServerOptions {
  bucket?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  rejectCreateOnly?: boolean;
  maxKeys?: number;
}

export interface LocalS3Entry {
  body: Uint8Array;
  etag: string;
  contentType: string;
  lastModified: string;
  lastModifiedIso: string;
}

export interface LocalHttpRequest {
  method: string;
  path: string;
  query?: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface LocalS3Server {
  endpoint: string;
  port: number;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  objects: Map<string, LocalS3Entry>;
  requests: LocalHttpRequest[];
  close(): Promise<void>;
}

export interface WebDavServerOptions {
  username?: string;
  password?: string;
  rejectCreateOnly?: boolean;
}

export interface LocalWebDavEntry {
  body: Uint8Array;
  etag: string;
  contentType: string;
  lastModified: string;
}

export interface LocalWebDavServer {
  endpoint: string;
  port: number;
  username: string;
  password: string;
  files: Map<string, LocalWebDavEntry>;
  dirs: Set<string>;
  requests: LocalHttpRequest[];
  close(): Promise<void>;
}

export function startLocalS3Server(
  options?: S3ServerOptions
): Promise<LocalS3Server>;

export function startLocalWebDavServer(
  options?: WebDavServerOptions
): Promise<LocalWebDavServer>;
