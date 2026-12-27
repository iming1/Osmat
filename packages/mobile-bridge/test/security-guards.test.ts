import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  evaluateWindowsDesktopAction,
  runAndroidSurvivalDoctor,
  runEndToEndSkillClosedLoop,
  scrubSkillForSharing,
  sealSkillShareBundle,
  sha256Hex,
  verifySealedSkillShareEnvelope,
} from '../src/index.js';

describe('@osmat/mobile-bridge — Android & Termux Survival Doctor', () => {
  it('transitions survival checks across default action_required, healthy, and honest_boundary states', () => {
    const defaults = runAndroidSurvivalDoctor();
    expect(defaults.keepAliveArchitecture).toBe('loopback_fgs_cursor');
    expect(defaults.checks).toHaveLength(5);

    const defById = Object.fromEntries(defaults.checks.map((c) => [c.id, c]));
    expect(defById.webview_screenoff_isolation?.status).toBe('healthy');
    expect(defById.vivo_fast_freezer?.status).toBe('action_required');
    expect(defById.vivo_fast_freezer?.remediationCommand).toBeTruthy();
    expect(defById.vscreen_keyguard_honesty?.status).toBe('healthy');
    expect(defById.termux_phantom_process?.status).toBe('action_required');
    expect(defById.termux_phantom_process?.remediationCommand).toBeTruthy();
    expect(defById.termux_glibc_bionic?.status).toBe('healthy');

    const locked = runAndroidSurvivalDoctor({
      vivoBgAllowed: true,
      screenLocked: true,
      phantomLimitRaised: true,
      glibcPatched: false,
    });
    const lockById = Object.fromEntries(locked.checks.map((c) => [c.id, c]));
    expect(lockById.vivo_fast_freezer?.status).toBe('healthy');
    expect(lockById.vivo_fast_freezer?.remediationCommand).toBeUndefined();
    expect(lockById.vscreen_keyguard_honesty?.status).toBe('honest_boundary');
    expect(lockById.vscreen_keyguard_honesty?.detail).toContain('USER_UNLOCK_REQUIRED');
    expect(lockById.termux_phantom_process?.status).toBe('healthy');
    expect(lockById.termux_phantom_process?.remediationCommand).toBeUndefined();
    expect(lockById.termux_glibc_bionic?.status).toBe('action_required');
  });
});

describe('@osmat/mobile-bridge — Deterministic SkillPiiScrubber & NIP-44 Sealed Envelope', () => {
  it('redacts CN/E.164/hyphenated phones, emails, addresses, JSON/Bearer/URL secrets, personal entryTexts, and private packages', () => {
    const bundle = scrubSkillForSharing({
      skillName: '课题采购比价流 13800138000',
      appPackage: 'com.internal.procurement',
      entryTexts: ['首页', '搜索', '张老师课题组', '比价', '购物车', '收件人：李明', '确认'],
      rawNotes:
        '回调 https://gw.example.cn/cb?token=eyJ9988&sig=deadbeef 备用 +14155552671 或 +86-13912345678，邮箱 buyer@lab.edu.cn，密钥 sk_live=live_999 auth:BearerSecret123',
    });

    expect(bundle.format).toBe('osmat.skill.share.v1');
    expect(bundle.transportEnvelope).toBe('nip44_gift_wrap');
    expect(bundle.canRunImmediately).toBe(false);
    expect(bundle.includesRawTraceOrCoords).toBe(false);
    expect(bundle.blockedHighRisk).toBe(false);
    expect(bundle.skillName).toBe('课题采购比价流 [REDACTED_PHONE]');
    expect(bundle.exportedPackage).toBe('category:private_app');
    expect(bundle.sanitizedEntryChecks).toEqual(['首页', '搜索', '比价', '购物车', '确认']);
    expect(bundle.sanitizedNotes).toContain('token=[REDACTED_SECRET]');
    expect(bundle.sanitizedNotes).toContain('sig=[REDACTED_SECRET]');
    expect(bundle.sanitizedNotes).toContain('sk_live=[REDACTED_SECRET]');
    expect(bundle.sanitizedNotes).toContain('auth=[REDACTED_SECRET]');
    expect(bundle.sanitizedNotes).toContain('[REDACTED_EMAIL]');
    expect(bundle.sanitizedNotes).not.toContain('14155552671');
    expect(bundle.sanitizedNotes).not.toContain('13912345678');
    expect(bundle.sanitizedNotes).not.toContain('buyer@lab.edu.cn');

    const categories = new Set(bundle.findings.map((f) => f.category));
    expect(categories).toEqual(new Set(['phone_cn', 'email', 'url_secret_token', 'contact_handle', 'private_package']));

    // Hyphenated phone, CN address, JSON password, standalone Bearer JWT, and private key in entryTexts
    const highRisk = scrubSkillForSharing({
      skillName: '下单 138-0013-8000',
      appPackage: 'com.demo.shop',
      entryTexts: ['搜索', '-----BEGIN RSA PRIVATE KEY-----'],
      rawNotes: '地址：广东省深圳市南山区科技园路88号 密钥 "password": "MySecret99" Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    });
    expect(highRisk.blockedHighRisk).toBe(true);
    expect(highRisk.skillName).toContain('[REDACTED_PHONE]');
    expect(highRisk.sanitizedNotes).toContain('[REDACTED_ADDRESS]');
    expect(highRisk.sanitizedNotes).not.toContain('MySecret99');
    expect(highRisk.sanitizedNotes).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
  });

  it('preserves public packages, honors maskPrivatePackage & cn.corp.*, flags private keys, and scrubs linearly without ReDoS', () => {
    const publicBundle = scrubSkillForSharing({
      skillName: '通用课程播放',
      appPackage: 'com.chaoxing.mobile',
      entryTexts: ['课程', '播放', '下一节', '返回', '发送'],
      rawNotes: '无敏感备注',
    });
    expect(publicBundle.exportedPackage).toBe('com.chaoxing.mobile');
    expect(publicBundle.sanitizedEntryChecks).toEqual(['课程', '播放', '下一节', '返回', '发送']);
    expect(publicBundle.findings).toHaveLength(0);

    const corpMasked = scrubSkillForSharing({
      skillName: '企业审批流',
      appPackage: 'cn.corp.oa',
      entryTexts: ['确认'],
      rawNotes: '-----BEGIN EC PRIVATE KEY-----',
    });
    expect(corpMasked.exportedPackage).toBe('category:private_app');
    expect(corpMasked.blockedHighRisk).toBe(true);

    const explicitMasked = scrubSkillForSharing({
      skillName: '私有内测包',
      appPackage: 'dev.custom.sideload',
      entryTexts: ['首页'],
      rawNotes: 'ok',
      maskPrivatePackage: true,
    });
    expect(explicitMasked.exportedPackage).toBe('category:private_app');

    // Linear-time O(N) anti-ReDoS email scrubbing on large base64 blob while preserving precision
    const hugeNoisy = `blob=${'A1B2C3D4E5F6G7H8'.repeat(3000)} mail=alice.smith+tag@sub.example.co invalid=foo@bar not_email=a@.com phone=13812345678`;
    const t0 = performance.now();
    const linearRes = scrubSkillForSharing({
      skillName: 'Linear PII Check',
      appPackage: 'com.demo.app',
      entryTexts: ['首页', hugeNoisy],
      rawNotes: hugeNoisy,
    });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(100);
    expect(linearRes.sanitizedNotes).not.toContain('alice.smith+tag@sub.example.co');
    expect(linearRes.sanitizedNotes).not.toContain('13812345678');
    expect(linearRes.sanitizedNotes).toContain('[REDACTED_EMAIL]');
    expect(linearRes.sanitizedNotes).toContain('[REDACTED_PHONE]');
    expect(linearRes.sanitizedNotes).toContain('foo@bar');
    expect(linearRes.sanitizedNotes).toContain('a@.com');
  });

  it('keeps redacted text out of the entire serialized bundle across fields and calls', () => {
    for (const count of [12, 24]) {
      const words = Array.from({ length: count }, (_, i) => 'privateword' + i);
      const bundle = scrubSkillForSharing({
        skillName: count === 12 ? '' : '支付密码：test-pin',
        appPackage: 'cn.corp.privateapp',
        entryTexts: ['首页', 'privatecontact'],
        rawNotes: 'seed phrase:\n' + words.join(',\n') + '。保留备注\n' +
          '-----BEGIN EC PRIVATE KEY-----\nprivatebody\n-----END EC PRIVATE KEY-----\nuser@example.org',
      });
      expect(bundle.blockedHighRisk).toBe(true);
      expect(bundle.sanitizedNotes).toContain('。保留备注');
      expect(JSON.stringify(bundle)).not.toMatch(/privateword|test-pin|privatebody|privatecontact|privateapp|user@example/);
      expect(bundle.findings.every(f => f.originalSnippet === '')).toBe(true);
    }
  });

  it('redacts Bearer, Basic, and Token scheme-prefixed credentials after inline keys without leaking raw tokens', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzQyIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const basicB64 = 'dXNlcjpwYXNzMTIz+abc/def==';
    const shortToken = 'tok_short_987';

    const variants: Array<{ label: string; rawNotes: string; secret: string }> = [
      { label: 'auth header Bearer JWT', rawNotes: `auth: Bearer ${jwt}`, secret: jwt },
      { label: 'x-auth header Bearer JWT', rawNotes: `x-auth: Bearer ${jwt}`, secret: jwt },
      { label: 'JSON auth Bearer JWT', rawNotes: `{"auth": "Bearer ${jwt}"}`, secret: jwt },
      { label: 'query token=Bearer JWT', rawNotes: `https://api.example.cn/cb?token=Bearer ${jwt}&mode=sync`, secret: jwt },
      { label: 'auth header Basic Base64', rawNotes: `auth: Basic ${basicB64}`, secret: basicB64 },
      { label: 'auth header Token scheme', rawNotes: `auth: Token ${shortToken}`, secret: shortToken },
    ];

    for (const variant of variants) {
      const bundle = scrubSkillForSharing({
        skillName: `scheme check (${variant.label})`,
        appPackage: 'com.demo.shop',
        entryTexts: ['首页'],
        rawNotes: variant.rawNotes,
      });
      expect(bundle.sanitizedNotes, variant.label).toContain('[REDACTED_SECRET]');
      expect(bundle.sanitizedNotes, variant.label).not.toContain(variant.secret);
      expect(JSON.stringify(bundle), variant.label).not.toContain(variant.secret);
      expect(bundle.findings.every((f) => f.originalSnippet === '')).toBe(true);
    }

    const danglingScheme = scrubSkillForSharing({
      skillName: 'dangling scheme check',
      appPackage: 'com.demo.shop',
      entryTexts: ['首页'],
      rawNotes: 'auth: Bearer\n保留下一行',
    });
    expect(danglingScheme.sanitizedNotes).toBe('auth=[REDACTED_SECRET]\n保留下一行');
  });

  it('redacts Authorization/X-Authorization/Proxy-Authorization headers, JSON auth keys, standalone schemes, and multi-pair Cookies with single findings', () => {
    const basicB64 = 'dXNlcjpwYXNzMTIz+abc/def==';
    const shortBearer = 'tok_9876';
    const base64Bearer = 'YWJjZGVm+123/456==';
    const shortToken = 'tok_short_987';
    const longJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyIn0.sig123';

    const headerCases: Array<{ label: string; rawNotes: string; secret: string; expectedFindings: number }> = [
      { label: 'Authorization Basic', rawNotes: `Authorization: Basic ${basicB64}`, secret: basicB64, expectedFindings: 1 },
      { label: 'Authorization Token', rawNotes: `Authorization: Token ${shortToken}`, secret: shortToken, expectedFindings: 1 },
      { label: 'Authorization short Bearer', rawNotes: `Authorization: Bearer ${shortBearer}`, secret: shortBearer, expectedFindings: 1 },
      { label: 'Authorization Base64 Bearer', rawNotes: `Authorization: Bearer ${base64Bearer}`, secret: base64Bearer, expectedFindings: 1 },
      { label: 'Authorization JWT Bearer emits single finding', rawNotes: `Authorization: Bearer ${longJwt}`, secret: longJwt, expectedFindings: 1 },
      { label: 'X-Authorization Bearer', rawNotes: `X-Authorization: Bearer ${base64Bearer}`, secret: base64Bearer, expectedFindings: 1 },
      { label: 'Proxy-Authorization Basic', rawNotes: `Proxy-Authorization: Basic ${basicB64}`, secret: basicB64, expectedFindings: 1 },
      { label: 'JSON authorization key', rawNotes: `{"authorization": "Bearer ${shortBearer}"}`, secret: shortBearer, expectedFindings: 1 },
      { label: 'JSON x_authorization key', rawNotes: `{"x_authorization": "Token ${shortToken}"}`, secret: shortToken, expectedFindings: 1 },
      { label: 'JSON proxy_authorization key', rawNotes: `{"proxy_authorization": "Basic ${basicB64}"}`, secret: basicB64, expectedFindings: 1 },
      { label: 'standalone short Bearer', rawNotes: `凭据 Bearer ${shortBearer} 结束`, secret: shortBearer, expectedFindings: 1 },
      { label: 'standalone Base64 Bearer', rawNotes: `凭据 Bearer ${base64Bearer} 结束`, secret: base64Bearer, expectedFindings: 1 },
      { label: 'standalone Basic Base64', rawNotes: `凭据 Basic ${basicB64} 结束`, secret: basicB64, expectedFindings: 1 },
      { label: 'standalone Token credential', rawNotes: `凭据 Token ${shortToken} 结束`, secret: shortToken, expectedFindings: 1 },
    ];

    for (const tc of headerCases) {
      const bundle = scrubSkillForSharing({
        skillName: tc.label,
        appPackage: 'com.demo.shop',
        entryTexts: ['首页'],
        rawNotes: tc.rawNotes,
      });
      expect(bundle.sanitizedNotes, tc.label).toContain('[REDACTED_SECRET]');
      expect(bundle.sanitizedNotes, tc.label).not.toContain(tc.secret);
      expect(JSON.stringify(bundle), tc.label).not.toContain(tc.secret);
      expect(bundle.findings, tc.label).toHaveLength(tc.expectedFindings);
      expect(bundle.findings.every((f) => f.originalSnippet === ''), tc.label).toBe(true);
    }

    const multiCookie = scrubSkillForSharing({
      skillName: 'multi-pair cookie check',
      appPackage: 'com.demo.shop',
      entryTexts: ['首页'],
      rawNotes: 'Cookie: a=1; sid=super_secret_sid_999; csrftoken=csrf_val_77 保留中文备注\n下一行正常内容',
    });
    expect(multiCookie.sanitizedNotes).toBe('Cookie=[REDACTED_SECRET] 保留中文备注\n下一行正常内容');
    expect(multiCookie.sanitizedNotes).not.toContain('super_secret_sid_999');
    expect(multiCookie.sanitizedNotes).not.toContain('csrf_val_77');
    expect(multiCookie.findings).toHaveLength(1);

    for (const quotedCase of [
      {
        label: 'first-pair quoted cookie',
        rawNotes: 'Cookie: a="cookie_val_one_111"; sid=cookie_val_two_222; csrftoken=cookie_val_three_333 保留中文备注\n下一行正常内容',
      },
      {
        label: 'middle-pair quoted cookie',
        rawNotes: 'Cookie: a=cookie_val_one_111; sid="cookie_val_two_222"; csrftoken=cookie_val_three_333 保留中文备注\n下一行正常内容',
      },
    ]) {
      const quotedCookie = scrubSkillForSharing({
        skillName: quotedCase.label,
        appPackage: 'com.demo.shop',
        entryTexts: ['首页'],
        rawNotes: quotedCase.rawNotes,
      });
      expect(quotedCookie.sanitizedNotes, quotedCase.label).toBe('Cookie=[REDACTED_SECRET] 保留中文备注\n下一行正常内容');
      for (const placeholder of ['cookie_val_one_111', 'cookie_val_two_222', 'cookie_val_three_333']) {
        expect(quotedCookie.sanitizedNotes, quotedCase.label).not.toContain(placeholder);
        expect(JSON.stringify(quotedCookie), quotedCase.label).not.toContain(placeholder);
      }
      expect(quotedCookie.findings, quotedCase.label).toHaveLength(1);
    }

    const setCookie = scrubSkillForSharing({
      skillName: 'set-cookie multi-pair check',
      appPackage: 'com.demo.shop',
      entryTexts: ['首页'],
      rawNotes: 'Set-Cookie: sid=top_secret_sid_888; Path=/; HttpOnly; Secure\n保留第二行',
    });
    expect(setCookie.sanitizedNotes).toBe('Set-Cookie=[REDACTED_SECRET]; HttpOnly; Secure\n保留第二行');
    expect(setCookie.sanitizedNotes).not.toContain('top_secret_sid_888');
    expect(setCookie.findings).toHaveLength(1);

    const jsonCookie = scrubSkillForSharing({
      skillName: 'json cookie check',
      appPackage: 'com.demo.shop',
      entryTexts: ['首页'],
      rawNotes: '{"cookie": "a=\\"json_val_1\\"; sid=json_secret_sid_123", "note": "保留备注"}',
    });
    expect(jsonCookie.sanitizedNotes).not.toContain('json_val_1');
    expect(jsonCookie.sanitizedNotes).not.toContain('json_secret_sid_123');
    expect(jsonCookie.sanitizedNotes).toContain('"note": "保留备注"');
    expect(jsonCookie.findings).toHaveLength(1);
  });

  it('preserves benign Basic/Token prose, trailing remarks, and runs in linear time on crafted inputs', () => {
    const benignNotes = 'Basic setup and Basic setup. Check Token count and Token count. Basic configuration 保留中文备注\nBearer\n保留下一行';
    const benign = scrubSkillForSharing({
      skillName: 'benign prose check',
      appPackage: 'com.demo.shop',
      entryTexts: ['首页'],
      rawNotes: benignNotes,
    });
    expect(benign.sanitizedNotes).toBe(benignNotes);
    expect(benign.findings).toHaveLength(0);

    const crafted = [
      `Cookie: ${'k=v; '.repeat(3000)}tail_note`,
      `Cookie: ${'k="v"; '.repeat(3000)}quoted_tail_note`,
      `${'Cookie:'.repeat(3000)} no_equals`,
      `${'Basic aaaaaaaaaaaaaaa '.repeat(2000)}`,
      `${'Token bbbbbbbbbbbbbbb '.repeat(2000)}`,
      `Authorization: Bearer ${'A'.repeat(20000)}`,
    ].join('\n');

    const t0 = performance.now();
    const res = scrubSkillForSharing({
      skillName: 'ReDoS linear check',
      appPackage: 'com.demo.shop',
      entryTexts: ['首页'],
      rawNotes: crafted,
    });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(100);
    expect(res.sanitizedNotes).toContain('tail_note');
    expect(res.sanitizedNotes).toContain('quoted_tail_note');
    expect(res.sanitizedNotes).not.toContain('A'.repeat(20000));
  });

  it('seals deterministic HMAC-SHA256 NIP-44 envelope and rejects wrong salt, MAC tamper, or runnable mutation', () => {
    const closedLoop = runEndToEndSkillClosedLoop({ maskPrivatePackage: true });
    const { exportEnvelope } = closedLoop;
    expect(exportEnvelope).toBeDefined();
    if (!exportEnvelope) throw new Error('expected exportEnvelope to be defined');
    expect(exportEnvelope.cipherSuite).toBe('osmat-nip44-sim-hmac-sha256-v1');
    expect(exportEnvelope.sealedEnvelope).toMatch(
      /^osmat\.nip44\.v1\.[0-9a-f]{24}\.[A-Za-z0-9+/=]+\.[0-9a-f]{64}$/,
    );
    expect(exportEnvelope.bundle.canRunImmediately).toBe(false);
    expect(exportEnvelope.bundle.includesRawTraceOrCoords).toBe(false);
    expect(exportEnvelope.bundle.exportedPackage).toBe('category:private_app');
    expect(exportEnvelope.bundle.sanitizedNotes).not.toContain('13800138000');
    expect(exportEnvelope.bundle.sanitizedNotes).not.toContain('sec_demo_9981');
    expect(exportEnvelope.bundle.sanitizedNotes).not.toContain('buyer@example.org');
    expect(exportEnvelope.bundle.sanitizedEntryChecks).not.toContain('张老师采购群_内部备注');
    expect(verifySealedSkillShareEnvelope(exportEnvelope)).toBe(true);

    const customBundle = scrubSkillForSharing({
      skillName: '净水滤芯复购 13912345678',
      appPackage: 'com.jd.lib.productdetail',
      entryTexts: ['首页', '搜索', '老王私聊备注', '加入购物车'],
      rawNotes: '回调 https://api.example.cn/hook?token=tok_live_77',
    });
    const customSealed = sealSkillShareBundle(customBundle, 'owner-salt-2026');
    expect(verifySealedSkillShareEnvelope(customSealed, 'owner-salt-2026')).toBe(true);
    expect(verifySealedSkillShareEnvelope(customSealed, 'wrong-salt')).toBe(false);

    const tamperedMac = {
      ...customSealed,
      sealedEnvelope: `${customSealed.sealedEnvelope.slice(0, -2)}aa`,
    };
    expect(verifySealedSkillShareEnvelope(tamperedMac, 'owner-salt-2026')).toBe(false);

    const tamperedRunnable = {
      ...customSealed,
      bundle: { ...customSealed.bundle, canRunImmediately: true as never },
    };
    expect(verifySealedSkillShareEnvelope(tamperedRunnable, 'owner-salt-2026')).toBe(false);

    const tamperedNotes = {
      ...customSealed,
      bundle: { ...customSealed.bundle, sanitizedNotes: 'injected unauthenticated note' },
    };
    expect(verifySealedSkillShareEnvelope(tamperedNotes, 'owner-salt-2026')).toBe(false);
  });

  it('refuses to seal or verify high-risk bundles and omits exportEnvelope in closed-loop high-risk runs', () => {
    const highRiskBundle = scrubSkillForSharing({
      skillName: '高危凭据技能',
      appPackage: 'com.demo.shop',
      entryTexts: ['首页'],
      rawNotes: '-----BEGIN EC PRIVATE KEY-----\nsecret-material\n-----END EC PRIVATE KEY-----',
    });
    expect(highRiskBundle.blockedHighRisk).toBe(true);
    expect(() => sealSkillShareBundle(highRiskBundle, 'owner-salt-2026')).toThrow(/blockedHighRisk/i);

    const lowRiskBundle = scrubSkillForSharing({
      skillName: '常规比价技能',
      appPackage: 'com.demo.shop',
      entryTexts: ['首页'],
      rawNotes: '无敏感备注',
    });
    for (const invalidFlag of [undefined, null, 0, 'false'] as const) {
      const malformedBundle = { ...lowRiskBundle, blockedHighRisk: invalidFlag as never };
      expect(() => sealSkillShareBundle(malformedBundle, 'owner-salt-2026')).toThrow(/blockedHighRisk/i);
    }

    const salt = 'owner-salt-2026';
    const forgeSignedEnvelope = (bundle: typeof lowRiskBundle) => {
      const canonicalJson = JSON.stringify(bundle);
      const payloadSha256 = sha256Hex(canonicalJson);
      const nonceHex = sha256Hex(`osmat:nip44:nonce:${salt}:${payloadSha256}`).slice(0, 24);
      const base64Payload = Buffer.from(canonicalJson, 'utf8').toString('base64');
      const ipad = sha256Hex(`osmat:hmac:ipad:${salt}`);
      const opad = sha256Hex(`osmat:hmac:opad:${salt}`);
      const macHex = sha256Hex(`${opad}|${sha256Hex(`${ipad}|osmat.nip44.v1.${nonceHex}.${base64Payload}.${payloadSha256}`)}`);
      return {
        bundle,
        cipherSuite: 'osmat-nip44-sim-hmac-sha256-v1' as const,
        sealedEnvelope: `osmat.nip44.v1.${nonceHex}.${base64Payload}.${macHex}`,
        payloadSha256,
      };
    };

    expect(verifySealedSkillShareEnvelope(forgeSignedEnvelope(lowRiskBundle), salt)).toBe(true);
    expect(verifySealedSkillShareEnvelope(forgeSignedEnvelope(highRiskBundle), salt)).toBe(false);
    for (const invalidFlag of [undefined, null, 0, 'false'] as const) {
      const forged = forgeSignedEnvelope({ ...lowRiskBundle, blockedHighRisk: invalidFlag as never });
      expect(verifySealedSkillShareEnvelope(forged, salt)).toBe(false);
    }

    const blockedClosedLoop = runEndToEndSkillClosedLoop({
      rawNotes: '支付密码：123456 -----BEGIN RSA PRIVATE KEY-----',
    });
    expect(blockedClosedLoop.ok).toBe(false);
    expect(blockedClosedLoop.exportEnvelope).toBeUndefined();
    expect(blockedClosedLoop.inducedSkill).toBeDefined();
    expect(blockedClosedLoop.replay.ok).toBe(true);
  });
});

describe('@osmat/mobile-bridge — Win32 11-Stage Safety Gate & Non-Focus-Stealing Router', () => {
  it('blocks protected vaults, quoted/extensionless UAC/LSA executables, SelfSet terminals, and elevated UIPI targets fail-closed', () => {
    for (const vaultExe of [
      'KeePassXC.exe',
      'C:\\Program Files\\1Password\\1Password.exe',
      'Bitwarden.exe',
      'consent.exe',
      'lsass.exe',
      'logonui.exe',
      '"C:\\Windows\\System32\\CredentialUIBroker"',
    ]) {
      const res = evaluateWindowsDesktopAction({
        targetExe: vaultExe,
        windowClass: 'Win32ClassicDialog',
        action: 'click',
        deliveryPreference: 'auto',
      });
      expect(res.allowed).toBe(false);
      expect(res.blockedStage).toBe('Gate4_ProtectedVaultOrUac');
      expect(res.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
      expect(res.twoHopBarrierRequired).toBe(false);
    }

    const vaultClass = evaluateWindowsDesktopAction({
      targetExe: 'CustomVault.exe',
      windowClass: 'ProtectedVaultWindow',
      action: 'type_text',
      deliveryPreference: 'auto',
    });
    expect(vaultClass.allowed).toBe(false);
    expect(vaultClass.blockedStage).toBe('Gate4_ProtectedVaultOrUac');

    const selfTerminal = evaluateWindowsDesktopAction({
      targetExe: 'WindowsTerminal.exe',
      windowClass: 'CASCADIA_HOSTING_WINDOW_CLASS',
      action: 'type_text',
      deliveryPreference: 'foreground',
      isSelfProcessOrTerminal: true,
    });
    expect(selfTerminal.allowed).toBe(false);
    expect(selfTerminal.blockedStage).toBe('Gate4_SelfSetPromptInjection');
    expect(selfTerminal.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');

    const selfAgent = evaluateWindowsDesktopAction({
      targetExe: 'osmat.exe',
      windowClass: 'Chrome_WidgetWin_1',
      action: 'click',
      deliveryPreference: 'auto',
    });
    expect(selfAgent.allowed).toBe(false);
    expect(selfAgent.blockedStage).toBe('Gate4_SelfSetPromptInjection');

    const uipiBlocked = evaluateWindowsDesktopAction({
      targetExe: 'regedit.exe',
      windowClass: 'Win32ClassicDialog',
      action: 'click',
      deliveryPreference: 'auto',
      targetElevated: true,
    });
    expect(uipiBlocked.allowed).toBe(false);
    expect(uipiBlocked.blockedStage).toBe('Gate5_UipiIntegrityMismatch');
    expect(uipiBlocked.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
  });

  it('blocks background_post chord corruption and silent-drop UI frameworks at Gate 7', () => {
    const chordCorrupt = evaluateWindowsDesktopAction({
      targetExe: 'notepad.exe',
      windowClass: 'Win32ClassicDialog',
      action: 'modifier_chord',
      deliveryPreference: 'background_post',
    });
    expect(chordCorrupt.allowed).toBe(false);
    expect(chordCorrupt.blockedStage).toBe('Gate7_PostedChordCorruption');
    expect(chordCorrupt.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');

    for (const frameworkClass of [
      'Chrome_WidgetWin_1',
      'WinUIDesktopWin32WindowClass',
      'HwndWrapper',
      'CASCADIA_HOSTING_WINDOW_CLASS',
    ] as const) {
      const silentDrop = evaluateWindowsDesktopAction({
        targetExe: 'app.exe',
        windowClass: frameworkClass,
        action: 'click',
        deliveryPreference: 'background_post',
      });
      expect(silentDrop.allowed).toBe(false);
      expect(silentDrop.blockedStage).toBe('Gate7_SilentDropFramework');
      expect(silentDrop.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
    }
  });

  it('routes allowed targets across L0 CDP, L1 UIA, and L2 Two-Hop SendInput with strict password audit policy', () => {
    const l0Cdp = evaluateWindowsDesktopAction({
      targetExe: 'msedge.exe',
      windowClass: 'Chrome_WidgetWin_1',
      action: 'click',
      deliveryPreference: 'auto',
    });
    expect(l0Cdp.allowed).toBe(true);
    expect(l0Cdp.selectedRoute).toBe('L0_CDP_DOM_Ref');
    expect(l0Cdp.twoHopBarrierRequired).toBe(false);
    expect(l0Cdp.auditLogPolicy).toBe('length_and_sha256');
    expect(l0Cdp.floorJobIsolation).toBe(
      'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (no BREAKAWAY_OK, windowsHide=true)',
    );

    const l1WinUi = evaluateWindowsDesktopAction({
      targetExe: 'SystemSettings.exe',
      windowClass: 'WinUIDesktopWin32WindowClass',
      action: 'click',
      deliveryPreference: 'auto',
    });
    expect(l1WinUi.allowed).toBe(true);
    expect(l1WinUi.selectedRoute).toBe('L1_UIA_InvokePattern_PrintWindow');
    expect(l1WinUi.twoHopBarrierRequired).toBe(false);

    const l1Wpf = evaluateWindowsDesktopAction({
      targetExe: 'WpfClient.exe',
      windowClass: 'HwndWrapper',
      action: 'type_text',
      deliveryPreference: 'auto',
      isPasswordField: true,
    });
    expect(l1Wpf.allowed).toBe(true);
    expect(l1Wpf.selectedRoute).toBe('L1_UIA_InvokePattern_PrintWindow');
    expect(l1Wpf.twoHopBarrierRequired).toBe(false);
    expect(l1Wpf.auditLogPolicy).toBe('password_zero_hash_length_only');

    const l2ClassicChord = evaluateWindowsDesktopAction({
      targetExe: 'notepad.exe',
      windowClass: 'Win32ClassicDialog',
      action: 'modifier_chord',
      deliveryPreference: 'auto',
    });
    expect(l2ClassicChord.allowed).toBe(true);
    expect(l2ClassicChord.selectedRoute).toBe('L2_Foreground_TwoHopBarrier_SendInput');
    expect(l2ClassicChord.twoHopBarrierRequired).toBe(true);

    const l2ExplicitForeground = evaluateWindowsDesktopAction({
      targetExe: 'msedge.exe',
      windowClass: 'Chrome_WidgetWin_1',
      action: 'click',
      deliveryPreference: 'foreground',
      isPasswordField: true,
    });
    expect(l2ExplicitForeground.allowed).toBe(true);
    expect(l2ExplicitForeground.selectedRoute).toBe('L2_Foreground_TwoHopBarrier_SendInput');
    expect(l2ExplicitForeground.twoHopBarrierRequired).toBe(true);
    expect(l2ExplicitForeground.auditLogPolicy).toBe('password_zero_hash_length_only');

    const readPwdBlocked = evaluateWindowsDesktopAction({
      targetExe: 'msedge.exe',
      windowClass: 'Chrome_WidgetWin_1',
      action: 'read_password',
      deliveryPreference: 'foreground',
    });
    expect(readPwdBlocked.allowed).toBe(false);
    expect(readPwdBlocked.blockedStage).toBe('Gate4_ProtectedVaultOrUac');
    expect(readPwdBlocked.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
    expect(readPwdBlocked.auditLogPolicy).toBe('password_zero_hash_length_only');
  });
});
