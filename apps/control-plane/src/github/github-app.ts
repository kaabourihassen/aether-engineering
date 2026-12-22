import { Inject, Injectable } from '@nestjs/common';
import { problems, ProblemException } from '../common/problem.js';
import { APP_CONFIG, type AppConfig, type GithubAppConfig } from '../config/config.js';
import { AppAuth } from './app-auth.js';
import { GithubClient, GithubError } from './github.client.js';
import { TokenBroker } from './token-broker.js';

export interface GithubParts {
  config: GithubAppConfig;
  client: GithubClient;
  broker: TokenBroker;
}

/**
 * The GitHub App, when one is configured (IN-72). The only holder of the App key and of installation tokens; callers
 * that need GitHub take `require()`, which answers 503 GITHUB_NOT_CONFIGURED without an App.
 */
@Injectable()
export class GithubApp {
  private readonly parts: GithubParts | null;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    if (!config.github) {
      this.parts = null;
      return;
    }
    const client = new GithubClient(config.github, new AppAuth(config.github));
    this.parts = { config: config.github, client, broker: new TokenBroker(client) };
  }

  get configured(): boolean {
    return this.parts !== null;
  }

  require(): GithubParts {
    if (!this.parts) throw problems.githubNotConfigured();
    return this.parts;
  }
}

/** Maps a GitHub failure to the API's problem: 404 → NOT_FOUND (with `what`), anything else → 502 UPSTREAM_GITHUB. */
export function githubProblem(err: unknown, what: string): unknown {
  if (err instanceof ProblemException) return err;
  if (err instanceof GithubError) {
    if (err.code === 'NOT_FOUND') return problems.notFound(what);
    return problems.upstreamGithub(err.message);
  }
  return err;
}
