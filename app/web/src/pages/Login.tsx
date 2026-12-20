import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuthStatus, useLogin, useSetCredentials } from '@/api/queries';
import { Mascot } from '@/components/ui';

/**
 * 登录 / 首次初始化页（单账号密码门禁）。
 *
 * 两种表单形态：
 *   - 首次初始化（enabled && !hasCredential）：默认开启登录保护但还没设过账号，
 *     fnOS 审核要求首次访问漫画库前先完成账号设置。提交后服务端立刻发会话并进入应用。
 *   - 正常登录（enabled && hasCredential && !authenticated）：门禁开启且未登录。
 * 关闭门禁或已登录时直接跳走，避免用户手输 /login 卡住。
 */
export default function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation() as { state?: { from?: string } };
  const { data: auth, isLoading } = useAuthStatus();
  const login = useLogin();
  const setCredentials = useSetCredentials();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [err, setErr] = useState('');

  const needsSetup = !!auth?.enabled && !auth.hasCredential;
  const target = location.state?.from && location.state.from !== '/login' ? location.state.from : '/';

  // 门禁没开 / 已登录 → 不需要停留
  useEffect(() => {
    if (!isLoading && auth && (!auth.enabled || auth.authenticated)) {
      navigate(target, { replace: true });
    }
  }, [isLoading, auth, navigate, target]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    if (!username.trim() || !password) {
      setErr('请输入用户名和密码');
      return;
    }
    if (needsSetup) {
      if (password.length < 6) {
        setErr('密码至少 6 位');
        return;
      }
      if (password !== password2) {
        setErr('两次输入的密码不一致');
        return;
      }
      try {
        // 服务端在首次初始化成功时会直接种下会话 Cookie，无需再调一次登录
        await setCredentials.mutateAsync({ username: username.trim(), password });
        navigate(target, { replace: true });
      } catch (e2) {
        setErr(e2 instanceof Error ? e2.message : '设置失败');
      }
      return;
    }
    try {
      await login.mutateAsync({ username: username.trim(), password });
      navigate(target, { replace: true });
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : '登录失败');
    }
  };

  const busy = login.isPending || setCredentials.isPending;

  return (
    <div className="flex min-h-dvh items-center justify-center bg-ink-950 px-4">
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-2xl border border-ink-800 bg-ink-900 p-6 shadow-2xl"
      >
        <div className="mb-6 flex flex-col items-center gap-2">
          {/* 吉祥物当门面（品牌图标已在 favicon / 桌面图标上，这里不重复摆） */}
          <Mascot kind="login" className="h-28 w-28" />
          <h1 className="text-base font-semibold text-ink-300">
            {needsSetup ? '首次使用 · 创建管理员账号' : auth?.username ? '肥牛漫画' : '登录肥牛漫画'}
          </h1>
          <p className="text-center text-xs text-ink-500">
            {needsSetup
              ? '首次进入漫画库前，请先设置登录用户名和密码'
              : '这台设备已开启登录保护'}
          </p>
        </div>

        <label className="mb-3 block">
          <span className="mb-1 block text-xs text-ink-400">用户名</span>
          <input
            className="input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoFocus
          />
        </label>
        <label className="mb-3 block">
          <span className="mb-1 block text-xs text-ink-400">密码</span>
          <input
            type="password"
            className="input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={needsSetup ? 'new-password' : 'current-password'}
            placeholder={needsSetup ? '至少 6 位' : undefined}
          />
        </label>
        {needsSetup && (
          <label className="mb-4 block">
            <span className="mb-1 block text-xs text-ink-400">确认密码</span>
            <input
              type="password"
              className="input"
              value={password2}
              onChange={(e) => setPassword2(e.target.value)}
              autoComplete="new-password"
              placeholder="再输一次密码"
            />
          </label>
        )}

        {err && <p className="mb-3 text-xs text-red-400">{err}</p>}

        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-lg bg-brand-600 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-60"
        >
          {busy ? (needsSetup ? '创建中…' : '登录中…') : needsSetup ? '创建账号并进入' : '登录'}
        </button>
        {needsSetup && (
          <p className="mt-3 text-center text-[11px] leading-relaxed text-ink-500">
            账号仅保存在本机；之后可在「设置 → 登录保护」修改账号密码或关闭登录保护
          </p>
        )}
      </form>
    </div>
  );
}
