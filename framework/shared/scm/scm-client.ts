// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ScmBase, ScmCallContext, ScmChanges, ScmCommit, ScmConnectionConfig, ScmPullRequest, ScmPullRequestListing, ScmRepository, ScmRequestBudget } from './contract.js'
import { ScmBudgetExceeded } from './contract.js'
import { GitHubScmProvider } from './github.js'
import { CodehubScmProvider } from './codehub.js'
import { GitCodeScmProvider } from './gitcode.js'
import { ScmTransport } from './transport.js'

export class ScmClient {
  private readonly transport = new ScmTransport()
  private readonly github = new GitHubScmProvider()
  private readonly codehub = new CodehubScmProvider()
  private readonly gitcode = new GitCodeScmProvider()

  private providerOf(connection: ScmConnectionConfig): ScmBase {
    if (connection.provider === 'codehub') return this.codehub
    if (connection.provider === 'gitcode') return this.gitcode
    return this.github
  }

  private call(connection: ScmConnectionConfig, budget?: ScmRequestBudget): ScmCallContext {
    const provider = this.providerOf(connection)
    return this.transport.context(connection, budget, (options) => provider.headersFor(connection, options))
  }

  async checkIdentity(connection: ScmConnectionConfig, budget?: ScmRequestBudget): Promise<string> {
    return this.providerOf(connection).checkIdentity(this.call(connection, budget), connection)
  }

  async repository(connection: ScmConnectionConfig, apiPath: string, budget?: ScmRequestBudget): Promise<ScmRepository> {
    return this.providerOf(connection).repository(this.call(connection, budget), connection, apiPath)
  }

  async listPullRequests(connection: ScmConnectionConfig, repositoryId: string, apiPath: string, options: { updatedAfter: Date; page?: string }, budget?: ScmRequestBudget): Promise<ScmPullRequestListing> {
    return this.providerOf(connection).listPullRequests(this.call(connection, budget), connection, repositoryId, apiPath, options)
  }

  async pullRequest(connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number, budget?: ScmRequestBudget): Promise<ScmPullRequest> {
    return this.providerOf(connection).pullRequest(this.call(connection, budget), connection, repositoryId, apiPath, number)
  }

  async commits(connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number, budget?: ScmRequestBudget): Promise<ScmCommit[]> {
    return this.providerOf(connection).commits(this.call(connection, budget), connection, repositoryId, apiPath, number)
  }

  async changes(connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number, budget?: ScmRequestBudget): Promise<ScmChanges> {
    return this.providerOf(connection).changes(this.call(connection, budget), connection, repositoryId, apiPath, number)
  }

  async headBlobSha(connection: ScmConnectionConfig, repositoryId: string, apiPath: string, ref: string, path: string, budget?: ScmRequestBudget): Promise<string | undefined> {
    try {
      return await this.providerOf(connection).headBlobSha(this.call(connection, budget), connection, repositoryId, apiPath, ref, path)
    } catch (error) {
      if (error instanceof ScmBudgetExceeded) throw error
      return undefined
    }
  }
}
