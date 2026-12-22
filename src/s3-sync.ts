import {createHash} from "node:crypto";
import {createReadStream, promises as fs} from "node:fs";
import {join, relative} from "node:path";
import Bottleneck from "bottleneck";
import mime from "mime-types";
import {
  S3Client,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  DeleteObjectCommand,
  S3ClientConfig,
  PutObjectCommandInput,
} from "@aws-sdk/client-s3";
import {
  CloudFrontClient,
  CloudFrontClientConfig,
  CreateInvalidationCommand,
} from "@aws-sdk/client-cloudfront";

// The AWS SDK opens at most 50 connections per client by default.
const DEFAULT_PARALLEL_UPLOADS = 50;

const calculateMD5 = (filePath: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const hash = createHash("md5");
    const stream = createReadStream(filePath);
    stream.on("data", (data) => hash.update(data));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });

async function* getFiles(dir: string): AsyncGenerator<string> {
  const entries = await fs.readdir(dir, {withFileTypes: true, recursive: true});
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;
    yield join(entry.parentPath ?? entry.path, entry.name);
  }
}

type LocalFileInfo = {key: string; md5: string; localPath: string};

const getLocalFiles = async (config: SyncConfig) => {
  const map = new Map<string, LocalFileInfo>();
  for await (const file of getFiles(config.path)) {
    const key = relative(config.path, file);
    map.set(key, {key, md5: await calculateMD5(file), localPath: file});
  }
  return map;
};

type RemoteFileInfo = {key: string; md5: string | null};

type Put = {key: string; command: PutObjectCommand};

const safeParseJson = <T>(str: string): T | null => {
  try {
    return JSON.parse(str);
  } catch (e) {
    return null;
  }
};

const getRemoteFiles = async (client: S3Client, config: SyncConfig) => {
  const map = new Map<string, RemoteFileInfo>();

  let isTruncated = true;

  const command = new ListObjectsV2Command({
    Bucket: config.bucket,
  });

  while (isTruncated) {
    const res = await client.send(command);
    const {Contents, IsTruncated, NextContinuationToken} = res;
    for (const obj of Contents || []) {
      const key = obj.Key!;
      map.set(key, {
        key,
        md5: obj.ETag ? safeParseJson(obj.ETag) : null,
      });
    }
    isTruncated = IsTruncated!;
    command.input.ContinuationToken = NextContinuationToken;
  }
  return map;
};

const upload = async (opts: {
  client: S3Client;
  config: SyncConfig;
  localFiles: Map<string, LocalFileInfo>;
  remoteFiles: Map<string, RemoteFileInfo>;
}) => {
  const {client, config, localFiles, remoteFiles} = opts;

  const uploadLimiter = new Bottleneck({
    maxConcurrent: config.parallelUploads ?? DEFAULT_PARALLEL_UPLOADS,
  });

  const runPut = ({key, command}: Put) =>
    uploadLimiter.schedule(async () => {
      const startFile = performance.now();
      console.log("🔄", key);
      await client.send(command);
      console.log(
        "✅",
        key,
        `in ${Math.round(performance.now() - startFile)}ms`
      );
    });

  const immutablePuts: Put[] = [];
  const entryPuts: Put[] = [];
  let needsInvalidation = false;

  for (const [key, local] of localFiles) {
    const remote = remoteFiles.get(key);
    remoteFiles.delete(key);
    if (remote) {
      if (remote.md5 === local.md5) {
        // console.log("md5 matches", key);
        continue;
      } else {
        needsInvalidation = true;
      }
    }
    const getCacheControl = () => {
      if (key.endsWith(".html") || key.endsWith(".txt")) {
        return "no-cache, must-revalidate, s-maxage=315360000";
      }
      if (key === "favicon.ico") {
        return "public, max-age=43200, s-maxage=315360000";
      }
      return "public, max-age=31536000, immutable";
    };
    const command = new PutObjectCommand({
      Bucket: config.bucket,
      Key: local.key,
      Body: createReadStream(local.localPath),
      ACL: "public-read",
      CacheControl: getCacheControl(),
      ContentType: mime.lookup(local.localPath) || "application/octet-stream",
      ...config.putObjectConfig?.(local.localPath),
    });
    const isImmutable = command.input.CacheControl?.includes("immutable");
    (isImmutable ? immutablePuts : entryPuts).push({key, command});
  }
  const {customPuts} = config;
  if (customPuts) {
    for (const {command, md5} of customPuts) {
      const key = command.input.Key!;
      const remote = remoteFiles.get(key);
      remoteFiles.delete(key);
      if (remote) {
        if (md5 && remote.md5 === md5) {
          continue;
        } else {
          needsInvalidation = true;
        }
      }
      entryPuts.push({key, command});
    }
  }

  // Entry files (html, service worker) reference the immutable ones, so they
  // must not go live before all of those exist.
  await Promise.all(immutablePuts.map(runPut));
  await Promise.all(entryPuts.map(runPut));
  return {needsInvalidation};
};

const performInvalidation = async (config: SyncConfig) => {
  const cfClient = new CloudFrontClient({
    region: config.region,
    ...config.cloudfrontClientConfig,
  });
  console.log("🔄", "invalidating");
  const invalidation = new CreateInvalidationCommand({
    DistributionId: config.cloudfrontDistributionId,
    InvalidationBatch: {
      CallerReference: new Date().toISOString(),
      Paths: {
        Quantity: 1,
        Items: ["/*"],
      },
    },
  });
  await cfClient.send(invalidation);
  console.log("✅", "invalidation done");
};

const DEFAULT_UNUSED_ASSET_STATE_KEY = "__unused-assets.json";

/** Maps the key of each unused file to the ISO date of the first deploy without it. */
type UnusedAssets = Record<string, string>;

const loadUnusedAssets = async (
  client: S3Client,
  config: SyncConfig,
  stateKey: string
): Promise<UnusedAssets> => {
  const res = await client.send(
    new GetObjectCommand({Bucket: config.bucket, Key: stateKey})
  );
  return JSON.parse(await res.Body!.transformToString());
};

const saveUnusedAssets = (
  client: S3Client,
  config: SyncConfig,
  stateKey: string,
  unusedAssets: UnusedAssets
) =>
  client.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: stateKey,
      Body: JSON.stringify(unusedAssets, null, 2),
      CacheControl: "no-store",
      ContentType: "application/json",
    })
  );

const deleteFiles = async (
  client: S3Client,
  config: SyncConfig,
  keys: string[]
) => {
  const deleteLimiter = new Bottleneck({
    maxConcurrent: config.parallelUploads ?? DEFAULT_PARALLEL_UPLOADS,
  });
  await Promise.all(
    keys.map((key) =>
      deleteLimiter.schedule(async () => {
        await client.send(
          new DeleteObjectCommand({Bucket: config.bucket, Key: key})
        );
        console.log("❌", key);
      })
    )
  );
};

/** Expects `remoteFiles` to hold only the files that are not part of this deploy. */
const deleteOldFiles = async (opts: {
  config: SyncConfig;
  remoteFiles: Map<string, RemoteFileInfo>;
  client: S3Client;
}) => {
  const {config, remoteFiles, client} = opts;
  const maxAgeInDays = config.deleteAfterMaxAgeInDays;
  if (maxAgeInDays <= 0) {
    await deleteFiles(client, config, [...remoteFiles.keys()]);
    return;
  }

  const stateKey = config.unusedAssetStateKey ?? DEFAULT_UNUSED_ASSET_STATE_KEY;
  const hasStateFile = remoteFiles.delete(stateKey);
  let previous: UnusedAssets = {};
  if (hasStateFile) {
    try {
      previous = await loadUnusedAssets(client, config, stateKey);
    } catch (e) {
      // Continuing with an empty list would restart the clock of every file.
      console.warn(`⚠️ can't read ${stateKey}, skipping cleanup`, e);
      return;
    }
  }

  const now = Date.now();
  const unusedAssets: UnusedAssets = {};
  const expiredKeys: string[] = [];
  for (const key of remoteFiles.keys()) {
    const unusedSince = previous[key] ?? new Date(now).toISOString();
    const ageInDays = (now - Date.parse(unusedSince)) / 1000 / 60 / 60 / 24;
    if (ageInDays > maxAgeInDays) {
      expiredKeys.push(key);
    } else {
      unusedAssets[key] = unusedSince;
    }
  }

  await saveUnusedAssets(client, config, stateKey, unusedAssets);
  await deleteFiles(client, config, expiredKeys);
};

type SyncConfig = {
  path: string;
  bucket: string;
  /**
   * Days to keep a file after the first deploy that no longer contains it.
   * `0` deletes it right away.
   */
  deleteAfterMaxAgeInDays: number;
  /**
   * Key of the JSON file in the bucket that lists the unused files. Defaults to
   * `__unused-assets.json`. Not used if `deleteAfterMaxAgeInDays` is `0`.
   */
  unusedAssetStateKey?: string;
  region: string;
  s3ClientConfig?: S3ClientConfig;
  putObjectConfig?: (path: string) => PutObjectCommandInput;
  cloudfrontClientConfig?: CloudFrontClientConfig;
  cloudfrontDistributionId: string;
  /** Also limits the parallel deletes. Defaults to 50. */
  parallelUploads?: number;
  customPuts?: {command: PutObjectCommand; md5?: string}[];
};

const sync = async (config: SyncConfig) => {
  const start = performance.now();
  const s3 = new S3Client({region: config.region, ...config.s3ClientConfig});
  const [localFiles, remoteFiles] = await Promise.all([
    getLocalFiles(config),
    getRemoteFiles(s3, config),
  ]);
  console.log(`🔁 synced in ${Math.round(performance.now() - start)}ms`);
  const {needsInvalidation} = await upload({
    client: s3,
    config,
    localFiles,
    remoteFiles,
  });

  await Promise.all([
    ...(needsInvalidation ? [performInvalidation(config)] : []),
    deleteOldFiles({config, remoteFiles, client: s3}),
  ]);
};

export default sync;
