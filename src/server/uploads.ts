import { realpath } from 'fs/promises';
import path from 'path';
import { NoPermissionError } from '@nocobase/acl';
import type { Context, Next } from '@nocobase/actions';
import type { Collection, Model } from '@nocobase/database';
import type { Application } from '@nocobase/server';
import { storagePathJoin } from '@nocobase/utils';
import type { AccessResolver } from './access';
import { forbidden } from './errors';
import { throwHttp } from './request';

interface FileManager {
  storagesCache: Map<number | string, { type: string; options?: { documentRoot?: string; public?: boolean } }>;
  authorizeFileAccess?(
    ctx: Context,
    file: { appName: string; dataSourceKey: string; collectionName: string; id: string; preview: boolean },
  ): Promise<boolean>;
}

/** The files a request asks for, as paths below the upload folder. Null when the request does not tell. */
export function requestedUploads(originalUrl: string, header: (name: string) => string): string[] | null {
  const prefix = `/${process.env.APP_PUBLIC_PATH ?? ''}/storage/uploads/`.replace(/\/{2,}/g, '/');
  const toPath = (url: string) => decodeURIComponent(url.split(/[?#]/)[0]).replace(/\/{2,}/g, '/');
  try {
    const own = toPath(originalUrl);
    if (own.startsWith(prefix)) {
      return [own.slice(prefix.length)];
    }
    // nginx and Caddy serve the file themselves and ask for permission before that. A client can add the header that its
    // proxy does not set, so each of them must pass.
    const nginx = header('X-Original-URI');
    const caddy = header('X-Forwarded-Uri');
    if ((!nginx && !caddy) || (nginx && !toPath(nginx).startsWith(prefix))) {
      return null;
    }
    // Caddy removes the prefix before it asks.
    return [nginx, caddy].filter(Boolean).map((url) => {
      const file = toPath(url);
      return file.startsWith(prefix) ? file.slice(prefix.length) : file.replace(/^\//, '');
    });
  } catch {
    return null;
  }
}

/** The same rules as the file manager. */
function documentRoot(root = process.env.LOCAL_STORAGE_DEST || 'storage/uploads') {
  const [, inStorage] = root.replace(/\\/g, '/').match(/^(?:\.\/)?storage(?:\/+(.*))?$/) ?? [];
  return /^(?:\.[\\/])?storage(?:[\\/]|$)/.test(root) ? storagePathJoin(inStorage ?? '') : path.resolve(root);
}

/** Links to uploaded files lead to an address that only needs a login. Applies the rules of the file collection there. */
export function createUploadGuard(app: Application, getResolvers: () => AccessResolver[]) {
  const canView = async (ctx: Context, resolver: AccessResolver, collection: Collection, file: Model) => {
    const { acl, name: dataSourceKey } = resolver.dataSource;
    const key = collection.model.primaryKeyAttribute;
    const id = file.get(key) as string | number;
    const fileManager = app.pm.get('file-manager') as unknown as FileManager;
    const access = { appName: app.name || 'main', dataSourceKey, collectionName: collection.name, id: String(id) };
    if (await fileManager.authorizeFileAccess?.(ctx, { ...access, preview: false })) {
      return true;
    }
    try {
      const params = { filter: { [key]: id } };
      const options = { resourceName: collection.name, actionName: 'view', params };
      const { mergedParams } = await acl.resolveActionParams(ctx, options);
      const filter = mergedParams?.filter ?? params.filter;
      return Boolean(await collection.repository.findOne({ filter, context: ctx }));
    } catch (error) {
      if (error instanceof NoPermissionError) {
        return false;
      }
      throw error;
    }
  };

  const checkUpload = async (ctx: Context, upload: string, storages: FileManager['storagesCache']) => {
    const target = path.resolve(storagePathJoin('uploads'), upload);
    // The real path also finds the record when the address is spelled differently, for example in capitals on Windows.
    const file = await realpath(target).catch(() => null);
    if (!file || path.basename(target).includes(':')) {
      throw forbidden(upload);
    }
    for (const resolver of getResolvers()) {
      for (const collection of resolver.db?.collections.values() ?? []) {
        // Anyone can create attachments for a file name they know, so an attachment does not give access either.
        if (collection.options.template !== 'file' || collection.name === 'attachments') {
          continue;
        }
        const names = [...new Set([path.basename(file), path.basename(target)])];
        for (const record of (await collection.repository.find({ filter: { filename: names } })) as Model[]) {
          const storage = storages.get(record.get('storageId') as string);
          if (storage?.type !== 'local' || storage.options?.public) {
            continue;
          }
          const folder = String(record.get('path') ?? '').replace(/^[\\/]+/, '');
          const stored = path.resolve(
            documentRoot(storage.options?.documentRoot),
            folder,
            record.get('filename') as string,
          );
          const isSame = (await realpath(stored).catch(() => null)) === file;
          // Every record of the file counts. Otherwise creating a second one would open it.
          if (isSame && !(await canView(ctx, resolver, collection, record))) {
            throw forbidden(upload);
          }
        }
      }
    }
  };

  return async function betterAclUploadGuard(ctx: Context, next: Next) {
    const { resourceName, actionName } = ctx.action;
    const storages = (app.pm.get('file-manager') as unknown as FileManager | undefined)?.storagesCache;
    // Without a user the action itself refuses, unless the server is set to make all uploads public.
    if (resourceName !== 'auth' || actionName !== 'checkLegacyFileAccess' || !storages || !ctx.state.currentUser) {
      return next();
    }
    if (process.env.LEGACY_LOCAL_STORAGE_PUBLIC_ACCESS === 'true') {
      return next();
    }
    try {
      const uploads = requestedUploads(ctx.originalUrl, (name) => ctx.get(name));
      if (!uploads) {
        throw forbidden('storage/uploads');
      }
      for (const upload of uploads) {
        await checkUpload(ctx, upload, storages);
      }
    } catch (error) {
      throwHttp(ctx, error);
    }
    await next();
  };
}
