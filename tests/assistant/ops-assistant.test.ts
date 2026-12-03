// ops-assistant 纯函数单元测试：node --experimental-strip-types --test tests/assistant/
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyModelError, continuationPrompt, modelChain, nextFallback } from "../../extensions/ops-assistant/fallback.ts";
import { detectExpiredCredentials, modelHint, reloginAdvice, shouldNotify } from "../../extensions/ops-assistant/credentials.ts";
import { OPS_COMMANDS, reportPrefix, sanitizeArgs } from "../../extensions/ops-assistant/commands.ts";
import { formatAccount, formatStatus, principalName, shortModel } from "../../extensions/ops-assistant/status.ts";
import { iamEndpoint, isRegion, lookupIdentity, parseAccountAlias, parseCallerIdentity, piPackageRoot, stsEndpoint } from "../../extensions/ops-assistant/identity.ts";
import { ensureReportDir } from "../../extensions/ops-assistant/reports.ts";
import { parseAccountInfo, sanitizeFeedback, targetLines } from "../../extensions/aws-ops-guard/confirm.ts";
import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------- fallback ----------
test("classifyModelError: 限流 / 不可用 / 凭证 / 其他", () => {
  assert.equal(classifyModelError("ThrottlingException: Too many tokens, please wait before trying again."), "throttled");
  assert.equal(classifyModelError("ServiceUnavailableException: Bedrock is unable to process your request"), "throttled");
  assert.equal(classifyModelError("Validation error: The provided model identifier is invalid."), "unavailable");
  assert.equal(classifyModelError("AccessDeniedException: Model use case details have not been submitted for this account."), "unavailable");
  assert.equal(classifyModelError("ExpiredTokenException: The security token included in the request is expired"), "credentials");
  assert.equal(classifyModelError("ValidationException: messages: text content blocks must be non-empty"), "other");
  assert.equal(classifyModelError(undefined), "other");
  assert.equal(classifyModelError("HTTP 429 Too Many Requests"), "throttled");
  // RequestId 等字段里偶然出现的 429 不算限流
  assert.equal(classifyModelError("ValidationException (RequestId: 4429-abcd-0429)"), "other");
});

test("modelChain: 主模型在前、去重、去空", () => {
  assert.deepEqual(modelChain("a", "b, a ,,c"), ["a", "b", "c"]);
  assert.deepEqual(modelChain(undefined, ""), []);
  assert.deepEqual(modelChain("a", undefined), ["a"]);
});

test("nextFallback: 按链顺序跳过已尝试的模型；用尽返回 undefined", () => {
  const chain = ["a", "b", "c"];
  assert.equal(nextFallback(chain, "a", new Set(["a"])), "b");
  assert.equal(nextFallback(chain, "b", new Set(["a", "b"])), "c");
  assert.equal(nextFallback(chain, "c", new Set(["a", "b", "c"])), undefined);
  // 用户手动切到链外模型后失败：从链首开始
  assert.equal(nextFallback(chain, "x", new Set(["x"])), "a");
  // 用户手动切到备用模型 b 后失败：先试其后的 c，再回到 a
  assert.equal(nextFallback(chain, "b", new Set(["b"])), "c");
  assert.equal(nextFallback(chain, "b", new Set(["b", "c"])), "a");
  assert.equal(nextFallback([], "a", new Set()), undefined);
});

test("continuationPrompt: 说明原因并提醒不要重复写操作", () => {
  const text = continuationPrompt("m1", "m2", "throttled");
  assert.match(text, /m1/);
  assert.match(text, /m2/);
  assert.match(text, /不要重复执行/);
});

// ---------- credentials ----------
test("detectExpiredCredentials: 失败结果宽松匹配", () => {
  assert.ok(detectExpiredCredentials("An error occurred (ExpiredToken) when calling the DescribeAlarms operation"));
  assert.ok(detectExpiredCredentials("Error when retrieving token from sso: Token has expired and refresh failed"));
  assert.ok(detectExpiredCredentials("An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation"));
  // 护栏默认不带凭证执行 bash：这不是凭证过期
  assert.ok(!detectExpiredCredentials("Unable to locate credentials. You can configure credentials by running \"aws configure\"."));
  assert.ok(!detectExpiredCredentials("An error occurred (AccessDenied) when calling the ListBuckets operation"));
});

test("detectExpiredCredentials: 成功结果只认 CLI 错误行，不把查询数据误判为过期", () => {
  assert.ok(detectExpiredCredentials("EXIT:254\nAn error occurred (ExpiredToken) when calling the DescribeAlarms operation: expired", false));
  assert.ok(detectExpiredCredentials("The SSO session associated with this profile has expired or is otherwise invalid.", false));
  const cloudTrail = JSON.stringify({ Events: [{ EventName: "GetObject", CloudTrailEvent: "{\"errorCode\":\"ExpiredTokenException\"}" }] });
  assert.ok(!detectExpiredCredentials(cloudTrail, false));
  assert.ok(detectExpiredCredentials(cloudTrail, true));
});

test("reloginAdvice / modelHint: CloudShell 与本地给出不同建议，并禁止模型自行处理凭证", () => {
  assert.match(reloginAdvice(true), /CloudShell/);
  assert.match(reloginAdvice(false), /pi-bedrock-login/);
  assert.match(modelHint(false), /不要尝试自行配置/);
});

test("shouldNotify: 间隔内只提示一次", () => {
  assert.ok(shouldNotify(undefined, 1000));
  assert.ok(!shouldNotify(1000, 30_000));
  assert.ok(shouldNotify(1000, 61_000));
});

// ---------- commands ----------
const ENV = { opsRegion: "ap-northeast-1", reportPrefix: "/home/u/pi-reports/20261203-101500-cost" };
const command = (name: string) => {
  const found = OPS_COMMANDS.find((c) => c.name === name);
  assert.ok(found, name);
  return found;
};

test("OPS_COMMANDS: 命令齐全、名称唯一、thinking 档位按场景设置", () => {
  const names = OPS_COMMANDS.map((c) => c.name);
  assert.deepEqual(names, ["cost", "alarms", "investigate", "security-check", "report"]);
  assert.equal(new Set(names).size, names.length);
  assert.equal(command("cost").thinking, "low");
  assert.equal(command("investigate").thinking, "high");
});

test("OPS_COMMANDS: 提示词带默认值与参数，分析类命令要求只读", () => {
  assert.match(command("alarms").prompt("", ENV) ?? "", /ap-northeast-1/);
  assert.match(command("alarms").prompt("eu-west-1", ENV) ?? "", /eu-west-1/);
  assert.match(command("cost").prompt("上月", ENV) ?? "", /上月/);
  for (const name of ["cost", "alarms", "investigate", "security-check"]) {
    assert.match(command(name).prompt("x", ENV) ?? "", /只读/, name);
  }
  assert.equal(command("investigate").prompt("", ENV), undefined);
  const report = command("report").prompt("", ENV) ?? "";
  assert.match(report, /20261203-101500-cost\.md/);
  assert.match(report, /-1\.csv/);
});

test("sanitizeArgs: 去控制字符、折叠空白、限制长度", () => {
  assert.equal(sanitizeArgs("  a\u0000b\n\tc  "), "a b c");
  assert.equal(sanitizeArgs(undefined), "");
  assert.equal(sanitizeArgs("x".repeat(2000)).length, 500);
});

test("reportPrefix: 时间戳 + 安全的主题名", () => {
  const now = new Date(2026, 11, 3, 9, 5, 7);
  assert.equal(reportPrefix("/home/u/pi-reports/", "S3 概况", now), "/home/u/pi-reports/20261203-090507-S3-概况");
  assert.equal(reportPrefix("/r", "../../etc/passwd", now), "/r/20261203-090507-etc-passwd");
  assert.equal(reportPrefix("/r", "", now), "/r/20261203-090507-report");
  assert.equal(reportPrefix("/r", "///", now), "/r/20261203-090507-report");
});

// ---------- status ----------
test("shortModel / principalName / formatAccount", () => {
  assert.equal(shortModel("global.anthropic.claude-sonnet-5"), "claude-sonnet-5");
  assert.equal(shortModel("us.amazon.nova-pro-v1:0"), "nova-pro-v1:0");
  assert.equal(shortModel("arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-sonnet-5"), "claude-sonnet-5");
  assert.equal(shortModel(undefined), "未选择");
  assert.equal(principalName("arn:aws:sts::123456789012:assumed-role/Admin/alice@example.com"), "Admin");
  assert.equal(principalName("arn:aws:iam::123456789012:user/bob"), "bob");
  assert.equal(principalName("arn:aws:iam::123456789012:root"), "root");
  assert.equal(formatAccount({ account: "123456789012", arn: "x", alias: "prod" }), "123456789012（prod）");
  assert.equal(formatAccount(undefined), "未知");
});

test("formatStatus: 查询中 / 成功 / 失败三种状态", () => {
  const base = { opsRegion: "us-east-1", model: "global.anthropic.claude-sonnet-5", bedrockRegion: "us-west-2", guardMode: "confirm" };
  assert.equal(formatStatus(base), "账号 查询中… · 区域 us-east-1 · 模型 claude-sonnet-5@us-west-2 · 护栏 confirm");
  const ok = formatStatus({ ...base, identity: { account: "123456789012", arn: "arn:aws:sts::123456789012:assumed-role/Ops/s", alias: "prod" } });
  assert.equal(ok, "账号 123456789012（prod） Ops · 区域 us-east-1 · 模型 claude-sonnet-5@us-west-2 · 护栏 confirm");
  assert.match(formatStatus({ ...base, identityError: "ExpiredToken" }), /未知（ExpiredToken）/);
  assert.doesNotMatch(formatStatus({ opsRegion: "us-east-1" }), /护栏/);
});

// ---------- identity ----------
test("parseCallerIdentity / parseAccountAlias: 解析 Query API 的 XML 响应", () => {
  const xml = `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:sts::123456789012:assumed-role/Ops/s</Arn>
    <UserId>AROA:s</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`;
  assert.deepEqual(parseCallerIdentity(xml), { account: "123456789012", arn: "arn:aws:sts::123456789012:assumed-role/Ops/s" });
  assert.equal(parseCallerIdentity("<Error><Code>ExpiredToken</Code></Error>"), undefined);
  assert.equal(parseAccountAlias("<ListAccountAliasesResult><AccountAliases>\n<member>my-prod</member></AccountAliases>"), "my-prod");
  assert.equal(parseAccountAlias("<ListAccountAliasesResult><AccountAliases/></ListAccountAliasesResult>"), undefined);
  assert.equal(parseAccountAlias("<AccountAliases><member>Bad Alias<script></member></AccountAliases>"), undefined);
});

test("stsEndpoint / iamEndpoint: 商业区、中国区、GovCloud", () => {
  assert.deepEqual(stsEndpoint("ap-northeast-1"), { hostname: "sts.ap-northeast-1.amazonaws.com", region: "ap-northeast-1" });
  assert.deepEqual(stsEndpoint("cn-north-1"), { hostname: "sts.cn-north-1.amazonaws.com.cn", region: "cn-north-1" });
  assert.deepEqual(iamEndpoint("eu-west-1"), { hostname: "iam.amazonaws.com", region: "us-east-1" });
  assert.deepEqual(iamEndpoint("cn-northwest-1"), { hostname: "iam.cn-north-1.amazonaws.com.cn", region: "cn-north-1" });
  assert.equal(iamEndpoint("us-gov-west-1"), undefined);
});

test("piPackageRoot: 只接受 pi 包目录内的入口", () => {
  assert.equal(piPackageRoot("/h/.local/share/pi-bedrock/npm-global/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
    "/h/.local/share/pi-bedrock/npm-global/lib/node_modules/@earendil-works/pi-coding-agent");
  assert.equal(piPackageRoot("C:\\Users\\u\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js"),
    "C:/Users/u/npm/node_modules/@earendil-works/pi-coding-agent");
  assert.equal(piPackageRoot("/usr/local/bin/pi"), undefined);
  assert.equal(piPackageRoot(undefined), undefined);
});

test("isRegion / lookupIdentity: 非法区域不发请求", async () => {
  assert.ok(isRegion("ap-northeast-1"));
  assert.ok(isRegion("us-gov-west-1"));
  assert.ok(!isRegion("a.evil.com/x"));
  const result = await lookupIdentity("a.evil.com/x");
  assert.match(result.error ?? "", /非法区域/);
  assert.equal(result.identity, undefined);
});

// ---------- reports ----------
test("ensureReportDir: 新建为 0700、收紧宽松权限、拒绝符号链接", { skip: process.platform === "win32" }, () => {
  const base = mkdtempSync(join(tmpdir(), "pi-reports-"));
  try {
    const dir = join(base, "pi-reports");
    assert.equal(ensureReportDir(dir), undefined);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    const loose = join(base, "loose");
    mkdirSync(loose, { mode: 0o755 });
    assert.equal(ensureReportDir(loose), undefined);
    assert.equal(statSync(loose).mode & 0o777, 0o700);
    const link = join(base, "link");
    symlinkSync(loose, link);
    assert.match(ensureReportDir(link) ?? "", /符号链接/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------- aws-ops-guard 确认框 ----------
test("parseAccountInfo: 校验格式；null 表示身份失效", () => {
  assert.deepEqual(parseAccountInfo({ account: "123456789012", alias: "prod", checkedAt: 1 }), { account: "123456789012", alias: "prod", checkedAt: 1 });
  assert.deepEqual(parseAccountInfo({ account: "123456789012", alias: "Bad Alias" }), { account: "123456789012" });
  assert.equal(parseAccountInfo({ account: "12345" }), undefined);
  assert.equal(parseAccountInfo("x"), undefined);
  assert.equal(parseAccountInfo(null), null);
});

test("targetLines: 显示账号与查询时间；未确认时醒目提示；身份切换时警告", () => {
  const at = new Date(2026, 11, 3, 9, 5, 7).getTime();
  assert.equal(targetLines({ account: "123456789012", alias: "prod", checkedAt: at }, "us-east-1", "aws cloudwatch put-metric-alarm", at + 5_000),
    "账号：123456789012（prod），09:05:07 查询    默认运维区域：us-east-1（命令中的 --region 优先）");
  assert.match(targetLines({ account: "123456789012", checkedAt: at }, "us-east-1", "x", at + 61_000), /可能已过期/);
  assert.match(targetLines(undefined, "us-east-1\u001b[2J", "x"), /默认运维区域：us-east-12J（/);
  assert.match(targetLines(undefined, "us-east-1", "x"), /未确认/);
  for (const cmd of ["aws s3 rb s3://b --profile prod", "AWS_PROFILE=prod aws ...", "aws sts assume-role --role-arn arn:aws:iam::1:role/x",
    "call_boto3(..., role_arn='x')", "AWS_SECRET_ACCESS_KEY=x AWS_SESSION_TOKEN=y aws ...", "AWS_CONFIG_FILE=/tmp/c aws s3 rb s3://b",
    "export AWS_ROLE_ARN=arn:aws:iam::1:role/r"]) {
    assert.match(targetLines({ account: "123456789012" }, "us-east-1", cmd), /身份切换/, cmd);
  }
  assert.doesNotMatch(targetLines({ account: "123456789012" }, "us-east-1", "aws cloudwatch put-metric-alarm --alarm-name a"), /身份切换/);
});

test("sanitizeFeedback: 去控制字符、保留换行、限制长度", () => {
  assert.equal(sanitizeFeedback("  阈值改为 95%\u001b[31m\n只通知 ops  "), "阈值改为 95% [31m\n只通知 ops");
  assert.equal(sanitizeFeedback(undefined), "");
  assert.equal(sanitizeFeedback("x".repeat(5000)).length, 1000);
});
