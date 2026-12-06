import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { del, get, friendlyError } from '../lib/api';
import { RequireLogin } from '../lib/auth';
import { useToast } from '../lib/toast';
import { Badge, Btn, Card, CardHead, Empty, ErrorState, Loading, PageHead } from '../components/ui';
import { fmtDateTime, fromNow } from '../lib/format';
import type { Device } from '../types';

const PLATFORM_NAME: Record<string, string> = {
  windows: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
};

function platformName(platform?: string | null): string {
  if (!platform) return '—';
  return PLATFORM_NAME[platform] ?? platform;
}

function DevicesInner() {
  const toast = useToast();
  /** 撤销成功后先本地标记，避免等 refetch 的间隙里按钮还能再点 */
  const [revoked, setRevoked] = useState<Record<string, true>>({});
  const [revoking, setRevoking] = useState<string | null>(null);

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['me', 'devices'],
    queryFn: () => get<{ devices: Device[] }>('/me/devices'),
  });

  // 契约是 { devices: [...] }，同时兼容后端直接返回数组
  const devices: Device[] = Array.isArray(data) ? (data as unknown as Device[]) : data?.devices ?? [];

  const revoke = async (d: Device) => {
    const label = d.deviceName || '该设备';
    const ok = window.confirm(
      `确认撤销「${label}」的授权？撤销后该设备立即失效，需要重新在 XBed Client Mod 中登录。`,
    );
    if (!ok) return;
    setRevoking(d.deviceId);
    try {
      await del(`/me/devices/${encodeURIComponent(d.deviceId)}`, undefined, { silent: true });
      setRevoked((prev) => ({ ...prev, [d.deviceId]: true }));
      toast.success('设备授权已撤销');
      await refetch();
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      setRevoking(null);
    }
  };

  const isActive = (d: Device) => (revoked[d.deviceId] ? false : d.status !== 'revoked');

  if (isLoading) {
    return (
      <div className="container">
        <Loading text="正在加载授权设备…" />
      </div>
    );
  }
  if (error) {
    return (
      <div className="container">
        <ErrorState error={error} onRetry={() => void refetch()} />
      </div>
    );
  }

  return (
    <div className="container">
      <PageHead
        title="授权设备"
        desc="XBed Client Mod 登录过的设备；撤销后该设备立即失效，需重新登录"
        actions={
          <>
            <Link to="/me" className="btn btn-ghost btn-sm">
              返回个人中心
            </Link>
            <Btn size="sm" variant="outline" onClick={() => void refetch()}>
              刷新
            </Btn>
          </>
        }
      />

      {!devices.length ? (
        <Card>
          <Empty
            text="暂无授权设备"
            extra="在 XBed Client Mod 中登录后，此处会显示设备列表。"
          />
        </Card>
      ) : (
        <div className="stack">
          {devices.map((d) => {
            const active = isActive(d);
            const busy = revoking === d.deviceId;
            return (
              <Card key={d.deviceId}>
                <CardHead
                  title={d.deviceName || '未命名设备'}
                  extra={
                    <>
                      {active ? <Badge kind="green">已授权</Badge> : <Badge kind="gray">已撤销</Badge>}
                      {active ? (
                        <Btn
                          size="sm"
                          variant="danger"
                          loading={busy}
                          disabled={revoking !== null && !busy}
                          onClick={() => void revoke(d)}
                        >
                          {busy ? '撤销中…' : '撤销授权'}
                        </Btn>
                      ) : null}
                    </>
                  }
                />
                <div className="card-body tight">
                  <div className="kv-list">
                    <div className="kv">
                      <span className="k">平台</span>
                      <span className="v">{platformName(d.platform)}</span>
                    </div>
                    <div className="kv">
                      <span className="k">客户端版本</span>
                      <span className="v mono">{d.clientVersion || '—'}</span>
                    </div>
                    <div className="kv">
                      <span className="k">Minecraft 版本</span>
                      <span className="v mono">{d.minecraftVersion || '—'}</span>
                    </div>
                    <div className="kv">
                      <span className="k">ReplayMod 版本</span>
                      <span className="v mono">{d.replaymodVersion || '—'}</span>
                    </div>
                    <div className="kv">
                      <span className="k">授权时间</span>
                      <span className="v num">{fmtDateTime(d.createdAt)}</span>
                    </div>
                    <div className="kv">
                      <span className="k">最近活动</span>
                      <span className="v" title={fmtDateTime(d.lastSeenAt)}>
                        {fromNow(d.lastSeenAt)}
                      </span>
                    </div>
                    {!active && d.revokedAt ? (
                      <div className="kv">
                        <span className="k">撤销时间</span>
                        <span className="v num">{fmtDateTime(d.revokedAt)}</span>
                      </div>
                    ) : null}
                    <div className="kv">
                      <span className="k">设备标识</span>
                      <span className="v mono truncate" style={{ display: 'inline-block', fontSize: 11, maxWidth: 260 }}>
                        {d.deviceId}
                      </span>
                    </div>
                    {d.lastIp ? (
                      <div className="kv">
                        <span className="k">最近 IP</span>
                        <span className="v mono">{d.lastIp}</span>
                      </div>
                    ) : null}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <p className="dim mt-16" style={{ fontSize: 12, lineHeight: 1.7 }}>
        设备只保存令牌哈希，XBed 不会保存你的玄剑密码。
      </p>
    </div>
  );
}

export function DevicesPage() {
  return (
    <RequireLogin>
      <DevicesInner />
    </RequireLogin>
  );
}
