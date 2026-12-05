/**
 * The R2 bucket for uploaded files (binding FILES) as a service. Uploads are optional: without
 * the binding `enabled` is false, reads find nothing and writes fail with StorageError.
 */
import { Context, Effect, Layer, Option } from 'effect';
import { StorageError } from './errors';
import { WikiEnv } from './WikiEnv';

type Body = ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob;

export interface FileStoreShape {
  readonly enabled: boolean;
  readonly get: (key: string) => Effect.Effect<Option.Option<R2ObjectBody>, StorageError>;
  readonly exists: (key: string) => Effect.Effect<boolean, StorageError>;
  readonly put: (key: string, body: Body, options?: R2PutOptions) => Effect.Effect<void, StorageError>;
  readonly delete: (key: string) => Effect.Effect<void, StorageError>;
}

export function makeFileStore(bucket: R2Bucket | undefined): FileStoreShape {
  if (!bucket) {
    const disabled = (operation: 'put' | 'delete', key: string) =>
      Effect.fail(new StorageError({ operation, key, cause: 'the FILES bucket is not configured' }));
    return {
      enabled: false,
      get: () => Effect.succeed(Option.none()),
      exists: () => Effect.succeed(false),
      put: (key) => disabled('put', key),
      delete: (key) => disabled('delete', key),
    };
  }
  return {
    enabled: true,
    get: (key) =>
      Effect.tryPromise({ try: () => bucket.get(key), catch: (cause) => new StorageError({ operation: 'get', key, cause }) }).pipe(
        Effect.map(Option.fromNullishOr),
      ),
    exists: (key) =>
      Effect.tryPromise({ try: () => bucket.head(key), catch: (cause) => new StorageError({ operation: 'get', key, cause }) }).pipe(
        Effect.map((head) => head !== null),
      ),
    put: (key, body, options) =>
      Effect.tryPromise({ try: () => bucket.put(key, body, options), catch: (cause) => new StorageError({ operation: 'put', key, cause }) }).pipe(
        Effect.asVoid,
      ),
    delete: (key) => Effect.tryPromise({ try: () => bucket.delete(key), catch: (cause) => new StorageError({ operation: 'delete', key, cause }) }),
  };
}

export class FileStore extends Context.Service<FileStore, FileStoreShape>()('kakia-wiki/FileStore') {
  static readonly layer = Layer.effect(FileStore)(Effect.map(Effect.service(WikiEnv), (env) => makeFileStore(env.FILES)));
}
