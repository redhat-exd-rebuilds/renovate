import { createClient, createCluster } from '@redis/client';
import is from '@sindresorhus/is';
import { GlobalConfig } from '../../../../config/global.ts';
import { logger } from '../../../../logger/index.ts';
import { outputCacheFile } from '../../../fs/index.ts';
import { normalizeRedisUrl } from '../../package/impl/redis.ts';
import { buildCacheKey } from '../../package/key.ts';
import { getLocalCacheFileName } from '../common.ts';
import type { RepoCacheRecord } from '../schema.ts';
import { RepoCacheBase } from './base.ts';

type RedisType =
  ReturnType<typeof createClient> | ReturnType<typeof createCluster> | null;

const NAMESPACE = 'repository';

export class RepoCacheRedis extends RepoCacheBase {
  private redisClient: RedisType;
  private readonly url;

  constructor(repository: string, fingerprint: string, url: string) {
    super(repository, fingerprint);
    this.url = url;
    this.redisClient = null;
  }

  async read(): Promise<string | null> {
    await this.ensureRedisClient();
    const cacheKey = this.getCacheKey();
    try {
      return (await this.redisClient?.get(cacheKey)) ?? null;
    } catch {
      logger.debug({ cacheKey }, 'Repository cache not found');
      return null;
    }
  }

  async write(data: RepoCacheRecord): Promise<void> {
    await this.ensureRedisClient();
    const stringifiedCache = JSON.stringify(data);
    const ttlDays = GlobalConfig.get('httpCacheTtlDays') ?? 90;
    try {
      await this.redisClient?.set(this.getCacheKey(), stringifiedCache, {
        EX: ttlDays * 24 * 60 * 60,
      });
      if (is.nonEmptyString(process.env.RENOVATE_X_REPO_CACHE_FORCE_LOCAL)) {
        const cacheLocalFileName = getLocalCacheFileName(
          this.platform,
          this.repository,
        );
        await outputCacheFile(cacheLocalFileName, stringifiedCache);
      }
    } catch (err) {
      logger.once.warn({ err }, 'Error while setting Redis cache value');
    }
  }

  override async cleanup(): Promise<void> {
    try {
      // https://github.com/redis/node-redis#disconnecting
      await this.redisClient?.disconnect();
    } catch (err) {
      logger.warn({ err }, 'Redis repository cache end failed');
    }
  }

  protected getCacheKey(): string {
    return buildCacheKey(NAMESPACE, this.platform, this.repository);
  }

  private async ensureRedisClient(): Promise<void> {
    if (this.redisClient !== null) {
      return;
    }
    this.redisClient = await this.getRedisClient();
  }

  private async getRedisClient(): Promise<RedisType> {
    const rewrittenUrl = normalizeRedisUrl(this.url);
    // If any replacement was made, it means the regex matched and we are in clustered mode
    const clusteredMode = rewrittenUrl.length !== this.url.length;

    const config = {
      url: rewrittenUrl,
      socket: {
        reconnectStrategy: (retries: number) => {
          // Reconnect after this time
          return Math.min(retries * 100, 3000);
        },
      },
      pingInterval: 30000, // 30s
    };

    const redisClient = clusteredMode
      ? createCluster({ rootNodes: [config] })
      : createClient(config);

    await redisClient.connect();
    return redisClient as RedisType;
  }
}
