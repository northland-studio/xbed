import type { UserRow } from './db/models.js';
import type { DeviceRow } from './lib/deviceAuth.js';

export interface AuthContext {
  /** 网页会话 ID；设备令牌认证时为空字符串 */
  sessionId: string;
  /** 会话创建时的等级快照（本会话内不刷新）；设备令牌恒为 0 */
  level: number;
  user: UserRow;
  /** 认证方式：网页 Cookie 会话 / 客户端设备令牌 */
  via?: 'web' | 'device';
  /** 设备令牌认证时对应的设备 ID */
  deviceId?: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
      /** 设备令牌认证时挂载的设备记录 */
      device?: DeviceRow;
    }
  }
}

export type AsyncHandler = (
  req: import('express').Request,
  res: import('express').Response,
  next: import('express').NextFunction,
) => unknown;
