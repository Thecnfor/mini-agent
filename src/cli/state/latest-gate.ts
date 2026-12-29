/**
 * 最新请求闸门：解决「旧请求慢回包覆盖新请求结果」。
 * 每次异步发起前 issue() 领取 token，回包后仅在 isCurrent(token) 为真时提交副作用。
 */
export class LatestGate {
  private nextToken = 0;

  issue(): number {
    this.nextToken += 1;
    return this.nextToken;
  }

  isCurrent(token: number): boolean {
    return token === this.nextToken && token > 0;
  }

  get latest(): number {
    return this.nextToken;
  }
}
