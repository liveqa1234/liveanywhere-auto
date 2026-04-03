/**
 * LiveAnywhere 이슈봇
 * 토스 이슈봇과 동일한 구조
 * 슬랙에서 "!이슈등록 [제목]" 입력 → Jira FAQH 프로젝트에 버그 티켓 자동 생성
 */

const { App } = require('@slack/bolt');
const { execSync, exec } = require('child_process');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
require('dotenv').config({ path: './env.txt' });

// ============================================================
// ✅ 설정
// ============================================================
const CONFIG = {
  JIRA_BASE_URL:   process.env.JIRA_BASE_URL   || 'https://liveanywhere.atlassian.net',
  JIRA_EMAIL:      process.env.JIRA_EMAIL       || 'alvin@liveanywhere.me',
  JIRA_API_TOKEN:  process.env.JIRA_API_TOKEN,
  JIRA_PROJECT_KEY: process.env.JIRA_PROJECT_KEY || 'FAQH',
  JIRA_ISSUE_TYPE:  process.env.JIRA_ISSUE_TYPE  || 'Bug',
};

// ============================================================
// ✅ Firebase 설정
// ============================================================
const FIREBASE_CONFIG = {
  PROJECT:       process.env.FIREBASE_PROJECT || 'liveanywhere-live1month',
  REFRESH_TOKEN: process.env.FIREBASE_REFRESH_TOKEN,
  ADB_PATH:      process.env.ADB_PATH || '/Users/liveanywhere_test/Library/Android/sdk/platform-tools/adb',
  DEVICE_IP:     process.env.ADB_DEVICE_IP || '',
  APP_IDS: {
    'android-staging': process.env.ANDROID_STAGING_APP_ID || '1:326461175001:android:c402489a89eb156bdc7ac8',
    'android-dev':     process.env.ANDROID_DEV_APP_ID     || '',
    'android-prod':    process.env.ANDROID_PROD_APP_ID    || '',
    'ios-staging':     process.env.IOS_STAGING_APP_ID     || '',
    'ios-dev':         process.env.IOS_DEV_APP_ID         || '',
    'ios-prod':        process.env.IOS_PROD_APP_ID        || '',
  },
};

// ============================================================
// ✅ 계정 설정
// ============================================================
const ACCOUNTS = {
  guest: {
    email:    process.env.GUEST_EMAIL    || 'alvin@liveanywhere.me',
    password: process.env.GUEST_PASSWORD || 'flqm12!@',
    device:   process.env.ADB_GUEST_DEVICE || 'R3CT80QJ3NL',
  },
  host: {
    email:    process.env.HOST_EMAIL    || 'livehost@liveanywhere.me',
    password: process.env.HOST_PASSWORD || 'flqmxptmxm12!@',
    device:   process.env.ADB_HOST_DEVICE || 'R3CRA0S6YRD',
  },
};

// ============================================================
// ✅ Android 패키지명 (환경별)
// ============================================================
const ANDROID_PACKAGES = {
  'android-staging': 'com.live1month.live1month.staging',
  'android-dev':     'com.live1month.live1month.dev',
  'android-prod':    'com.live1month.live1month',
};

// 환경별 설정 (stg/dev/prod)
const ENV_CONFIG = {
  stg:  { envKey: 'android-staging', deepLinkHost: 'staging-m.liveanywhere.me', apiBase: 'https://dev-1-api-gateway.liveanywhere.me' },
  dev:  { envKey: 'android-dev',     deepLinkHost: 'dev-m.liveanywhere.me',     apiBase: 'https://dev-1-api-gateway.liveanywhere.me' },
  prod: { envKey: 'android-prod',    deepLinkHost: 'm.liveanywhere.me',          apiBase: 'https://api-gateway.liveanywhere.me'       },
};

// access_token 캐시 (firebase CLI로 자동 갱신)
let _cachedToken = null;
let _tokenExpiresAt = 0;

// 디바이스 작업 락 (동시 실행 방지)
// !빌드설치, !로그인, !검색바 중 하나가 실행 중이면 다른 명령 차단
let _deviceBusy = false;
const acquireLock = () => { if (_deviceBusy) return false; _deviceBusy = true; return true; };
const releaseLock = () => { _deviceBusy = false; };

async function getAccessToken() {
  // 만료 1분 전이면 갱신
  if (_cachedToken && Date.now() < _tokenExpiresAt - 60000) {
    return _cachedToken;
  }
  // firebase CLI의 저장된 세션에서 직접 토큰 읽기
  const configPath = `${os.homedir()}/.config/configstore/firebase-tools.json`;
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  // tokens가 최상위에 있는 구조
  const tokens = config.tokens;
  if (!tokens?.access_token) throw new Error('Firebase 로그인 세션 없음. `firebase login` 실행 필요');

  const expiresAt = tokens.expires_at || 0;
  // 아직 유효하면 그대로 사용
  if (Date.now() < expiresAt - 60000) {
    _cachedToken    = tokens.access_token;
    _tokenExpiresAt = expiresAt;
    console.log('[Firebase] 기존 access_token 사용');
    return _cachedToken;
  }

  // 만료됐으면 firebase CLI 실행해서 토큰 갱신 유도
  console.log('[Firebase] access_token 만료됨, 갱신 중...');
  execSync(`/opt/homebrew/bin/firebase projects:list --project ${FIREBASE_CONFIG.PROJECT} > /dev/null 2>&1`, { timeout: 15000 });
  const updated = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!updated.tokens?.access_token) throw new Error('Firebase 토큰 갱신 실패');

  _cachedToken    = updated.tokens.access_token;
  _tokenExpiresAt = updated.tokens.expires_at || (Date.now() + 3600000);
  console.log('[Firebase] access_token 갱신 완료');
  return _cachedToken;
}
// ============================================================

const app = new App({
  token:     process.env.SLACK_BOT_TOKEN,
  appToken:  process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

// ============================================================
// Jira API 헬퍼
// ============================================================
function jiraAuthHeader() {
  const token = Buffer.from(`${CONFIG.JIRA_EMAIL}:${CONFIG.JIRA_API_TOKEN}`).toString('base64');
  return {
    'Authorization': `Basic ${token}`,
    'Content-Type':  'application/json',
    'Accept':        'application/json',
  };
}

/** Jira 이슈 생성 */
async function createJiraIssue(summary, reporterAccountId) {
  const body = {
    fields: {
      project:   { key: CONFIG.JIRA_PROJECT_KEY },
      summary,
      issuetype: { name: CONFIG.JIRA_ISSUE_TYPE },
    },
  };

  const res = await fetch(`${CONFIG.JIRA_BASE_URL}/rest/api/3/issue`, {
    method:  'POST',
    headers: jiraAuthHeader(),
    body:    JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Jira 이슈 생성 실패: ${res.status} - ${err}`);
  }
  return res.json(); // { id, key, self }
}

/** Jira 이슈 담당자 변경 */
async function assignJiraIssue(issueKey, accountId) {
  const res = await fetch(`${CONFIG.JIRA_BASE_URL}/rest/api/3/issue/${issueKey}/assignee`, {
    method:  'PUT',
    headers: jiraAuthHeader(),
    body:    JSON.stringify({ accountId }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`담당자 할당 실패: ${res.status} - ${err}`);
  }
}

/** Jira 이슈 제목 수정 */
async function updateJiraIssueSummary(issueKey, newSummary) {
  const res = await fetch(`${CONFIG.JIRA_BASE_URL}/rest/api/3/issue/${issueKey}`, {
    method:  'PUT',
    headers: jiraAuthHeader(),
    body:    JSON.stringify({ fields: { summary: newSummary }, update: {} }),
  });
  // 204 No Content = 성공, 그 외는 에러
  if (res.status !== 204 && !res.ok) {
    const err = await res.text();
    throw new Error(`제목 수정 실패: ${res.status} - ${err}`);
  }
}

/** Jira Done 트랜지션 찾아서 실행 */
async function closeJiraIssue(issueKey) {
  // 가능한 트랜지션 목록 조회
  const res = await fetch(`${CONFIG.JIRA_BASE_URL}/rest/api/3/issue/${issueKey}/transitions`, {
    headers: jiraAuthHeader(),
  });
  const data = await res.json();
  const doneTransition = data.transitions?.find(t =>
    ['done', 'complete', 'closed', 'resolved', '완료'].includes(t.name.toLowerCase())
  );
  if (!doneTransition) throw new Error('완료 트랜지션을 찾을 수 없습니다.');

  const res2 = await fetch(`${CONFIG.JIRA_BASE_URL}/rest/api/3/issue/${issueKey}/transitions`, {
    method:  'POST',
    headers: jiraAuthHeader(),
    body:    JSON.stringify({ transition: { id: doneTransition.id } }),
  });
  if (!res2.ok) {
    const err = await res2.text();
    throw new Error(`완료 처리 실패: ${res2.status} - ${err}`);
  }
}

/** Slack user ID → Jira accountId 조회 */
async function getJiraAccountId(slackUserId, client) {
  try {
    const info = await client.users.info({ user: slackUserId });
    const email = info.user?.profile?.email;
    if (!email) return null;

    const res = await fetch(
      `${CONFIG.JIRA_BASE_URL}/rest/api/3/user/search?query=${encodeURIComponent(email)}`,
      { headers: jiraAuthHeader() }
    );
    const users = await res.json();
    return users?.[0]?.accountId || null;
  } catch {
    return null;
  }
}

// ============================================================
// Slack Block Kit - 이슈 카드 빌더
// ============================================================
function buildIssueCard(issueKey, summary, state = 'default') {
  const jiraUrl = `${CONFIG.JIRA_BASE_URL}/browse/${issueKey}`;

  const blocks = [
    // 이슈 키 + 제목 바꾸기 버튼
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*<${jiraUrl}|${issueKey}>* ${summary}`,
      },
      accessory: {
        type: 'button',
        text: { type: 'plain_text', text: '제목 바꾸기', emoji: true },
        action_id: 'rename_issue',
        value: issueKey,
      },
    },
    // 추가 설정 안내
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: '스프린트, 라벨, 에픽, 우선순위, 기한 등을 설정하고 싶다면 👉',
      },
      accessory: {
        type: 'button',
        text: { type: 'plain_text', text: 'Jira에서 열기', emoji: true },
        url: jiraUrl,
        action_id: 'open_jira',
      },
    },
    { type: 'divider' },
    // 담당자 할당
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '*누가 해결할 이슈인가요?*' },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: '나에게 할당', emoji: true },
          style: 'primary',
          action_id: 'assign_to_me',
          value: issueKey,
        },
        {
          type: 'users_select',
          placeholder: { type: 'plain_text', text: '할당할 팀원...', emoji: true },
          action_id: 'assign_to_user',
        },
      ],
    },
    { type: 'divider' },
    // 처리완료
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '*이슈가 완료되었나요?*' },
      accessory: {
        type: 'button',
        text: { type: 'plain_text', text: '처리완료', emoji: true },
        style: 'danger',
        action_id: 'close_issue',
        value: issueKey,
        confirm: {
          title: { type: 'plain_text', text: '이슈를 완료처리 하시겠어요?' },
          text:  { type: 'mrkdwn', text: `*${issueKey}* 를 Done 상태로 변경합니다.` },
          confirm: { type: 'plain_text', text: '처리완료' },
          deny:    { type: 'plain_text', text: '취소' },
        },
      },
    },
  ];

  return blocks;
}

// ============================================================
// Firebase - 최신 릴리스 APK URL 조회
// ============================================================
async function getLatestRelease(envKey) {
  const appId = FIREBASE_CONFIG.APP_IDS[envKey];
  if (!appId) throw new Error(`App ID가 설정되지 않았어요: ${envKey}`);

  const token = await getAccessToken();
  const projectNumber = '326461175001';
  const url = `https://firebaseappdistribution.googleapis.com/v1/projects/${projectNumber}/apps/${appId}/releases?pageSize=1`;

  const res = await fetch(url, {
    headers: { 'Authorization': `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Firebase API 오류: ${res.status}`);
  const data = await res.json();
  return data.releases?.[0] || null;
}

async function downloadFile(url, destPath) {
  const token = await getAccessToken();
  const res = await fetch(url, {
    headers: { 'Authorization': `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`다운로드 실패: ${res.status}`);
  const buffer = await res.arrayBuffer();
  fs.writeFileSync(destPath, Buffer.from(buffer));
}

function getConnectedDevices() {
  try {
    const output = execSync(`${FIREBASE_CONFIG.ADB_PATH} devices`, { encoding: 'utf8' });
    return output.split('\n')
      .slice(1)
      .filter(line => line.includes('\tdevice'))
      .map(line => line.split('\t')[0].trim());
  } catch {
    return [];
  }
}

function adbInstall(apkPath, deviceId) {
  return new Promise((resolve, reject) => {
    const cmd = deviceId
      ? `${FIREBASE_CONFIG.ADB_PATH} -s ${deviceId} install -r "${apkPath}"`
      : `${FIREBASE_CONFIG.ADB_PATH} install -r "${apkPath}"`;
    exec(cmd, (err, stdout, stderr) => {
      const output = stdout + stderr;
      if (err || output.includes('FAILED') || output.includes('adb: error')) {
        reject(new Error(output || err?.message));
      } else {
        resolve(output);
      }
    });
  });
}

// ============================================================
// Android 앱 실행 + 성공 여부 확인
// ============================================================
function adbLaunchApp(packageName, deviceId) {
  return new Promise((resolve, reject) => {
    // 1단계: monkey로 앱 실행 (런처 인텐트 자동 탐색)
    const cmd = deviceId
      ? `${FIREBASE_CONFIG.ADB_PATH} -s ${deviceId} shell monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`
      : `${FIREBASE_CONFIG.ADB_PATH} shell monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`;

    exec(cmd, (err, stdout, stderr) => {
      const output = stdout + stderr;
      if (err || output.includes('error') || output.includes('Exception')) {
        reject(new Error(`앱 실행 실패: ${output || err?.message}`));
        return;
      }

      // 2단계: 3초 후 실제 프로세스 확인
      setTimeout(() => {
        const checkCmd = deviceId
          ? `${FIREBASE_CONFIG.ADB_PATH} -s ${deviceId} shell pidof ${packageName}`
          : `${FIREBASE_CONFIG.ADB_PATH} shell pidof ${packageName}`;

        exec(checkCmd, (err2, stdout2) => {
          const pid = stdout2.trim();
          if (pid && /^\d+$/.test(pid)) {
            resolve({ success: true, pid });
          } else {
            reject(new Error(`앱이 실행됐지만 프로세스를 찾을 수 없어요 (PID 없음)`));
          }
        });
      }, 3000);
    });
  });
}

// ============================================================
// 알림 권한 팝업 감지 + 허용 버튼 클릭
// resource-id 기반으로 정확하게 처리
// ============================================================
function adbHandleNotificationPermission(deviceId) {
  return new Promise((resolve) => {
    const adb = FIREBASE_CONFIG.ADB_PATH;
    const prefix = deviceId ? `-s ${deviceId}` : '';

    const dumpCmd = `${adb} ${prefix} shell uiautomator dump /sdcard/ui_dump.xml && ${adb} ${prefix} shell cat /sdcard/ui_dump.xml`;

    exec(dumpCmd, (err, stdout) => {
      if (err || !stdout) {
        console.log('[알림권한] UI dump 실패, 팝업 없는 것으로 간주');
        return resolve({ granted: false, reason: 'dump_failed' });
      }

      const xml = stdout;

      // 팝업 감지: permission_allow_button resource-id 존재 여부로 판단
      const isPermissionPopup =
        xml.includes('com.android.permissioncontroller:id/permission_allow_button') ||
        xml.includes('com.android.permissioncontroller:id/grant_dialog');

      if (!isPermissionPopup) {
        console.log('[알림권한] 권한 팝업 감지 안됨');
        return resolve({ granted: false, reason: 'no_popup' });
      }

      console.log('[알림권한] 권한 팝업 감지! 허용 버튼 좌표 파싱 중...');

      // permission_allow_button 의 bounds 추출
      // 예: resource-id="...permission_allow_button" ... bounds="[102,2115][978,2253]"
      const allowMatch = xml.match(
        /resource-id="com\.android\.permissioncontroller:id\/permission_allow_button"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/
      );

      if (allowMatch) {
        const cx = Math.floor((parseInt(allowMatch[1]) + parseInt(allowMatch[3])) / 2);
        const cy = Math.floor((parseInt(allowMatch[2]) + parseInt(allowMatch[4])) / 2);

        console.log(`[알림권한] 허용 버튼 좌표: (${cx}, ${cy}), tap 실행`);
        exec(`${adb} ${prefix} shell input tap ${cx} ${cy}`, (tapErr) => {
          if (tapErr) {
            console.log('[알림권한] tap 실패:', tapErr.message);
            return resolve({ granted: false, reason: 'tap_failed' });
          }
          console.log('[알림권한] 허용 버튼 클릭 완료!');
          resolve({ granted: true, cx, cy });
        });
      } else {
        // bounds가 resource-id 앞에 있는 경우 대비 (속성 순서 다를 때)
        // 전체 노드에서 permission_allow_button 포함 구간만 잘라서 재파싱
        const nodeMatch = xml.match(
          /(<node[^>]*resource-id="com\.android\.permissioncontroller:id\/permission_allow_button"[^>]*>)/
        );
        if (nodeMatch) {
          const boundsMatch = nodeMatch[1].match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
          if (boundsMatch) {
            const cx = Math.floor((parseInt(boundsMatch[1]) + parseInt(boundsMatch[3])) / 2);
            const cy = Math.floor((parseInt(boundsMatch[2]) + parseInt(boundsMatch[4])) / 2);
            console.log(`[알림권한] (fallback) 허용 버튼 좌표: (${cx}, ${cy}), tap 실행`);
            exec(`${adb} ${prefix} shell input tap ${cx} ${cy}`, (tapErr) => {
              resolve({ granted: !tapErr, reason: 'fallback_parse', cx, cy });
            });
            return;
          }
        }
        console.log('[알림권한] bounds 파싱 실패 — XML 구조 확인 필요');
        resolve({ granted: false, reason: 'parse_failed' });
      }
    });
  });
}

// ============================================================
// Android 앱 강제 종료
// ============================================================
function adbForceStop(packageName, deviceId) {
  return new Promise((resolve, reject) => {
    const cmd = deviceId
      ? `${FIREBASE_CONFIG.ADB_PATH} -s ${deviceId} shell am force-stop ${packageName}`
      : `${FIREBASE_CONFIG.ADB_PATH} shell am force-stop ${packageName}`;

    exec(cmd, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`앱 종료 실패: ${stderr || err.message}`));
      } else {
        console.log(`[앱종료] ${packageName} force-stop 완료`);
        resolve();
      }
    });
  });
}

// ============================================================
// 유틸: 대기
// ============================================================
const wait = (ms) => new Promise(r => setTimeout(r, ms));

// ============================================================
// 디바이스 화면 깨우기 + 잠금 해제
// ============================================================
// ============================================================
// 앱 실행 보장 (꺼져있거나 다른 앱이 켜져있으면 실행)
// ============================================================
async function ensureAppRunning(packageName, deviceId) {
  const adb    = FIREBASE_CONFIG.ADB_PATH;
  const prefix = deviceId ? `-s ${deviceId}` : '';

  // 포그라운드 앱 확인
  const foreground = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell dumpsys window | grep mCurrentFocus`, (err, stdout) => {
      resolve(stdout?.trim() || '');
    });
  });

  if (foreground.includes(packageName)) {
    console.log(`[앱실행보장] 이미 포그라운드 실행 중`);
    return;
  }

  // 백그라운드 or 다른 앱 → 완전 종료 후 재실행
  console.log(`[앱실행보장] 앱 강제 종료 후 재실행`);
  await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell am force-stop ${packageName}`, () => resolve());
  });
  await wait(1000);

  await new Promise((resolve, reject) => {
    exec(
      `${adb} ${prefix} shell monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`,
      (err, stdout, stderr) => {
        const out = stdout + stderr;
        (err || out.includes('error') || out.includes('Exception'))
          ? reject(new Error(`앱 실행 실패: ${out}`)) : resolve();
      }
    );
  });
  await wait(4000);
}

function wakeUpDevice(deviceId) {
  const adb    = FIREBASE_CONFIG.ADB_PATH;
  const prefix = deviceId ? `-s ${deviceId}` : '';
  return new Promise((resolve) => {
    // 화면 켜기
    exec(`${adb} ${prefix} shell input keyevent 224`, () => {
      setTimeout(() => {
        // 화면 해상도 조회 후 비율로 스와이프
        exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
          const m = stdout?.match(/(\d+)x(\d+)/);
          const h = m ? parseInt(m[2]) : 2640;
          const w = m ? parseInt(m[1]) : 1080;
          const cx = Math.floor(w / 2);
          const startY = Math.floor(h * 0.8);
          const endY   = Math.floor(h * 0.3);
          exec(`${adb} ${prefix} shell input swipe ${cx} ${startY} ${cx} ${endY} 300`, () => {
            console.log(`[디바이스] 화면 깨우기 + 잠금 해제 완료 (${deviceId || 'default'})`);
            resolve();
          });
        });
      }, 800);
    });
  });
}

// ============================================================
// 앱 홈화면 진입 확인 (포그라운드 패키지 체크)
// ============================================================
function adbWaitForForeground(packageName, deviceId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const adb = FIREBASE_CONFIG.ADB_PATH;
    const prefix = deviceId ? `-s ${deviceId}` : '';
    const interval = 1500;
    let elapsed = 0;

    const check = () => {
      // 삼성 기기 호환: dumpsys window mCurrentFocus로 포그라운드 확인
      exec(
        `${adb} ${prefix} shell dumpsys window | grep mCurrentFocus`,
        (err, stdout) => {
          if (!err && stdout.includes(packageName)) {
            console.log(`[로그인화면진입] ${packageName} 포그라운드 확인 완료`);
            return resolve(true);
          }
          elapsed += interval;
          if (elapsed >= timeoutMs) {
            console.log(`[로그인화면진입] ${timeoutMs}ms 내 포그라운드 진입 확인 못함`);
            return resolve(false);
          }
          setTimeout(check, interval);
        }
      );
    };
    check();
  });
}


const IOS_SIMULATOR_UDID = process.env.IOS_SIMULATOR_UDID || 'DFFB3433-3302-4806-99DA-BB1A77E6F539';

function getBootedSimulator() {
  try {
    const output = execSync('xcrun simctl list devices --json', { encoding: 'utf8' });
    const data = JSON.parse(output);
    for (const runtime of Object.values(data.devices)) {
      for (const device of runtime) {
        if (device.state === 'Booted') return device;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function bootSimulator(udid) {
  return new Promise((resolve, reject) => {
    exec(`xcrun simctl boot ${udid}`, (err, stdout, stderr) => {
      // 이미 부팅 중이면 무시
      if (err && !stderr.includes('already booted')) {
        reject(new Error(stderr || err.message));
      } else {
        resolve();
      }
    });
  });
}

function simctlInstall(ipaPath, udid) {
  return new Promise((resolve, reject) => {
    exec(`xcrun simctl install ${udid} "${ipaPath}"`, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout + stderr);
    });
  });
}

// ============================================================
// 메시지 감지: "!빌드설치 [android/ios] [staging/dev/prod]"
// 또는 "Firebase 최신 android staging 빌드 설치해줘" 같은 자연어
// ============================================================
const INSTALL_PATTERN = /(?:!빌드설치\s+|(firebase\s+)?(?:최신\s+)?)(android|ios)[- ](staging|dev|prod)(?:\s*빌드?\s*설치)?/i;

app.message(INSTALL_PATTERN, async ({ message, say }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const match = message.text.match(INSTALL_PATTERN);
  if (!match) return;

  const platform = match[2].toLowerCase();
  const env      = match[3].toLowerCase();
  const envKey   = `${platform}-${env}`;

  console.log(`[빌드설치] ${envKey} by ${message.user}`);

  if (!acquireLock()) {
    return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });
  }

  const loadingMsg = await say({
    text: `🔍 \`${envKey}\` 최신 빌드 조회 중...`,
    thread_ts: message.ts,
  });

  const reply = (text) => app.client.chat.update({
    channel: message.channel,
    ts:      loadingMsg.ts,
    text,
  });

  try {
    // 1. 최신 릴리스 조회
    const release = await getLatestRelease(envKey);
    if (!release) return reply(`❌ \`${envKey}\` 릴리스가 없어요.`);

    const version     = release.displayVersion || '?';
    const buildNum    = release.buildVersion   || '?';
    const downloadUri = release.binaryDownloadUri;
    if (!downloadUri) return reply(`❌ 다운로드 URI를 찾을 수 없어요.`);

    await reply(`⬇️  *v${version} (build ${buildNum})* 다운로드 중...`);

    // 2. APK 다운로드
    const suffix  = platform === 'ios' ? '.ipa' : '.apk';
    const tmpPath = path.join(os.tmpdir(), `liveanywhere-${envKey}-${Date.now()}${suffix}`);
    await downloadFile(downloadUri, tmpPath);

    // 3. iOS → 시뮬레이터 설치
    if (platform === 'ios') {
      // 시뮬레이터 부팅 확인
      let booted = getBootedSimulator();
      if (!booted) {
        await reply(`⬇️  *v${version} (build ${buildNum})* 다운로드 완료!\n📱 iPhone 17 Pro 시뮬레이터 부팅 중...`);
        await bootSimulator(IOS_SIMULATOR_UDID);
        // 부팅 대기
        await new Promise(r => setTimeout(r, 5000));
        booted = { udid: IOS_SIMULATOR_UDID, name: 'iPhone 17 Pro' };
        // Simulator UI 열기
        exec('open -a Simulator');
      }

      await reply(`📲 *v${version} (build ${buildNum})* 시뮬레이터에 설치 중...\n시뮬레이터: \`${booted.name || 'iPhone 17 Pro'}\``);

      try {
        await simctlInstall(tmpPath, booted.udid || IOS_SIMULATOR_UDID);
        fs.unlinkSync(tmpPath);
        return reply(
          `✅ *v${version} (build ${buildNum})* 설치 완료!\n` +
          `📱 시뮬레이터: \`${booted.name || 'iPhone 17 Pro'}\`  |  🌐 환경: \`${envKey}\``
        );
      } catch (err) {
        fs.unlinkSync(tmpPath);
        return reply(`❌ 시뮬레이터 설치 실패: ${err.message}`);
      }
    }

    // 4. 디바이스 확인
    const devices = getConnectedDevices();
    if (devices.length === 0) {
      fs.unlinkSync(tmpPath);
      return reply(`❌ 연결된 Android 디바이스가 없어요. USB 연결을 확인해주세요.`);
    }

    await reply(`📲 *v${version} (build ${buildNum})* 설치 중...\n디바이스 ${devices.length}대`);

    // 5~6. 단말별 순차 설치 + 실행
    const packageName = ANDROID_PACKAGES[envKey];
    const results = [];

    for (const device of devices) {
      // 5. 화면 깨우기 + 기존 앱 삭제 + 설치
      await wakeUpDevice(device);
      await wait(500);

      // 기존 앱 삭제 (없으면 무시)
      if (packageName) {
        await new Promise((resolve) => {
          exec(`${FIREBASE_CONFIG.ADB_PATH} -s ${device} shell pm uninstall ${packageName}`, () => resolve());
        });
        console.log(`[빌드설치] ${device} 기존 앱 삭제 완료`);
      }

      await adbInstall(tmpPath, device);
      console.log(`[빌드설치] ${device} 설치 완료`);

      if (!packageName) {
        results.push(`📱 디바이스 \`${device}\` ✅ 설치 완료 (자동 실행 스킵)`);
        continue;
      }

      try {
        // 6-1. 앱 실행
        const { pid } = await adbLaunchApp(packageName, device);

        // 6-2. 스플래시 대기
        await new Promise(r => setTimeout(r, 3000));

        // 6-3. 알림 권한 팝업 처리 (최대 3회)
        let permResult = { granted: false, reason: 'not_tried' };
        for (let attempt = 1; attempt <= 3; attempt++) {
          permResult = await adbHandleNotificationPermission(device);
          if (permResult.granted || permResult.reason === 'no_popup') break;
          await new Promise(r => setTimeout(r, 2000));
        }

        // 6-4. 홈화면 진입 대기
        await new Promise(r => setTimeout(r, 2000));
        const inForeground = await adbWaitForForeground(packageName, device, 12000);

        // 6-5. 앱 종료
        await wait(1000);
        await adbForceStop(packageName, device);

        results.push(
          `📱 \`${device}\` 🟢 성공 | PID: \`${pid}\` | ` +
          `${permResult.granted ? '🔔 알림허용' : '🔕 알림팝업없음'} | ` +
          `${inForeground ? '진입확인' : '진입확인불가'}`
        );
      } catch (launchErr) {
        results.push(`📱 \`${device}\` 🔴 실패: ${launchErr.message}`);
      }
    }

    fs.unlinkSync(tmpPath);

    await reply(
      `✅ *v${version} (build ${buildNum})* 설치 완료!\n` +
      `🌐 환경: \`${envKey}\`\n` +
      results.join('\n')
    );

  } catch (err) {
    console.error('[빌드설치 오류]', err.message);
    await reply(`❌ 설치 실패: ${err.message}`);
  } finally {
    releaseLock();
  }
});

// ============================================================
// 로그인 자동화
// Flutter WebView 기반 → UI dump 좌표 탐색 + text input 방식
//
// 개선 사항:
//  1. UI dump 중복 제거: Step5+6 통합 → dump 3회 → 2회
//  2. 스크린샷 on/off 플래그 (DEBUG_SCREENSHOTS=true 일 때만 촬영)
//     → 기본값 false: 스크린샷 7개 제거로 약 10~15초 단축
//  3. 이메일 입력 후 키보드 내리기 → dump → 비밀번호/로그인 버튼 좌표 한 번에 추출
// ============================================================

// UI dump XML에서 노드 bounds 중앙 좌표 추출 헬퍼
function parseBoundsCenter(xml, ...patterns) {
  for (const pattern of patterns) {
    const nodeMatch = xml.match(pattern);
    if (!nodeMatch) continue;
    const b = nodeMatch[1].match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (b) return {
      x: Math.floor((parseInt(b[1]) + parseInt(b[3])) / 2),
      y: Math.floor((parseInt(b[2]) + parseInt(b[4])) / 2),
    };
  }
  return null;
}

// UI dump 실행 후 XML 반환
function getUiDump(adb, prefix) {
  return new Promise((resolve) => {
    exec(
      `${adb} ${prefix} shell uiautomator dump /sdcard/ui_dump.xml && ${adb} ${prefix} shell cat /sdcard/ui_dump.xml`,
      (err, stdout) => resolve(stdout || '')
    );
  });
}

async function adbLoginFlow(packageName, deviceId, email = 'alvin@liveanywhere.me', password = 'flqm12!@', role = 'guest') {
  const adb    = FIREBASE_CONFIG.ADB_PATH;
  const prefix = deviceId ? `-s ${deviceId}` : '';

  // ── 화면 해상도 조회
  const screenSize = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
      const m = stdout?.match(/(\d+)x(\d+)/);
      resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
    });
  });
  console.log(`[로그인] 화면 해상도: ${screenSize.w}x${screenSize.h}`);



  // ── 스크린샷 헬퍼
  // DEBUG_SCREENSHOTS=true 환경변수 설정 시에만 촬영 (평소엔 스킵으로 속도 향상)
  const debugShots = process.env.DEBUG_SCREENSHOTS === 'true'; // 기본값 true, 끄려면 DEBUG_SCREENSHOTS=false
  const debugTs  = Date.now();
  const debugDir = debugShots ? `${os.homedir()}/Desktop/login_debug_${debugTs}` : null;
  if (debugDir) fs.mkdirSync(debugDir, { recursive: true });

  const screenshot = (stepName) => {
    if (!debugShots) return Promise.resolve();
    return new Promise((resolve) => {
      const src  = `/sdcard/debug_${stepName}.png`;
      const dest = `${debugDir}/${stepName}.png`;
      exec(`${adb} ${prefix} shell screencap -p ${src} && ${adb} ${prefix} pull ${src} ${dest}`, (err) => {
        console.log(err ? `[디버그] 스크린샷 실패 (${stepName})` : `[디버그] 스크린샷 저장: ${dest}`);
        resolve();
      });
    });
  };

  // ── tap / type / keyevent 헬퍼
  const tap = (x, y, desc) => new Promise((resolve, reject) => {
    console.log(`[로그인] tap (${x}, ${y}) - ${desc}`);
    exec(`${adb} ${prefix} shell input tap ${x} ${y}`, (err) =>
      err ? reject(new Error(`tap 실패 (${desc}): ${err.message}`)) : resolve()
    );
  });

  const type = async (text, desc) => {
    console.log(`[로그인] input text - ${desc}`);
    for (const char of text) {
      const escaped = char === ' ' ? '%s' : char
        .replace(/\\/g,  '\\\\')
        .replace(/"/g,   '\\"')
        .replace(/'/g,   "\\'")
        .replace(/&/g,   '\\&')
        .replace(/</g,   '\\<')
        .replace(/>/g,   '\\>')
        .replace(/\|/g,  '\\|')
        .replace(/;/g,   '\\;')
        .replace(/\$/g,  '\\$')
        .replace(/`/g,   '\\`');
        // !, @, # 이스케이프 불필요 (오히려 깨짐)
      await new Promise((resolve, reject) => {
        exec(`${adb} ${prefix} shell input text "${escaped}"`, (err) =>
          err ? reject(new Error(`문자 입력 실패 (${char}): ${err.message}`)) : resolve()
        );
      });
      await wait(80);
    }
  };

  const keyevent = (code) => new Promise((resolve) => {
    exec(`${adb} ${prefix} shell input keyevent ${code}`, () => resolve());
  });

  try {
    // ── Step 0. 화면 깨우기 + 잠금 해제
    await wakeUpDevice(deviceId);
    await wait(500);

    // ── Step 1. 앱 클린 스타트
    console.log('[로그인] Step 1: force-stop → launch');
    await adbForceStop(packageName, deviceId).catch(() => {});
    await wait(1000);
    await new Promise((resolve, reject) => {
      exec(
        `${adb} ${prefix} shell monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`,
        (err, stdout, stderr) => {
          const out = stdout + stderr;
          (err || out.includes('error') || out.includes('Exception'))
            ? reject(new Error(`앱 실행 실패: ${out}`)) : resolve();
        }
      );
    });
    await wait(4000); // WebView 초기화 포함
    await screenshot('01_after_launch');

    // ── Step 2. 알림 권한 팝업
    console.log('[로그인] Step 2: 알림 권한 팝업 확인');
    const permResult = await adbHandleNotificationPermission(deviceId);
    if (permResult.granted) await wait(1500);
    await screenshot('02_after_permission');

    // ── Step 3. 툴팁 소멸 대기
    await wait(2000);
    await screenshot('03_login_screen');

    // ── Step 4. 이메일/휴대폰 번호로 시작하기
    console.log('[로그인] Step 4: 이메일/휴대폰 번호로 시작하기 탭');
    await tap(749, 1470, '이메일 버튼');
    await wait(1500);
    await screenshot('04_after_email_btn');

    // ── Step 5. 이메일 입력 → 키보드 닫기
    console.log('[로그인] Step 5: 이메일 입력 → 키보드 닫기');
    await type(email, '이메일');
    await wait(500);
    await keyevent(111); // KEYCODE_ESCAPE → 키보드 닫기
    await wait(800);     // 키보드 완전히 내려갈 때까지 대기
    await screenshot('05_after_email_input');

    // ── Step 6. UI dump → 비밀번호 필드 tap → 입력
    // 키보드가 내려간 상태에서 dump하므로 전체 UI 노출 (dump 1회)
    console.log('[로그인] Step 6: UI dump → 비밀번호 필드 tap → 입력');
    const dumpXml1 = await getUiDump(adb, prefix);

    const pwBounds = parseBoundsCenter(dumpXml1, /(<node[^>]*password="true"[^>]*>)/);
    if (!pwBounds) throw new Error('비밀번호 필드를 찾을 수 없어요 (UI dump)');
    console.log(`[로그인] 비밀번호 필드: (${pwBounds.x}, ${pwBounds.y})`);

    await tap(pwBounds.x, pwBounds.y, '비밀번호 필드');
    await wait(1500); // 키보드 올라올 때까지 대기
    await screenshot('06a_before_password_type');
    await type(password, '비밀번호');
    await wait(800);
    await screenshot('06_after_password_input');

    // ── Step 7. 키보드 닫기 → UI dump → 로그인 버튼 tap
    console.log('[로그인] Step 7: 키보드 닫기 → 로그인 버튼 탐색 → tap');
    await keyevent(111); // 키보드 닫기
    await wait(800);

    // dump 2회 (Step 6과 별도 — 키보드 상태가 달라지므로 재취득)
    const dumpXml2  = await getUiDump(adb, prefix);
    const loginBounds = parseBoundsCenter(
      dumpXml2,
      /(<node[^>]*text="로그인"[^>]*class="android\.widget\.Button"[^>]*>)/,
      /(<node[^>]*class="android\.widget\.Button"[^>]*text="로그인"[^>]*>)/
    );
    if (!loginBounds) throw new Error('로그인 버튼을 찾을 수 없어요 (UI dump)');
    console.log(`[로그인] 로그인 버튼: (${loginBounds.x}, ${loginBounds.y})`);

    await tap(loginBounds.x, loginBounds.y, '로그인 버튼');
    await wait(3000);
    await screenshot('08_after_login_tap');

    // ── Step 8. 홈화면 진입 대기
    console.log('[로그인] Step 8: 홈화면 진입 대기 (5초)');
    await wait(5000);
    await screenshot('08_home');

    // ── Step 9. 내 정보 탭 tap → 로그인 확인
    console.log('[로그인] Step 9: 내 정보 탭 진입');
    const dumpXml3 = await getUiDump(adb, prefix);
    const myInfoTab = parseBoundsCenter(
      dumpXml3,
      /(<node[^>]*text="내 정보"[^>]*>)/,
      /(<node[^>]*content-desc="내 정보"[^>]*>)/
    );
    if (!myInfoTab) throw new Error('내 정보 탭을 찾을 수 없어요 (UI dump)');
    console.log(`[로그인] 내 정보 탭: (${myInfoTab.x}, ${myInfoTab.y})`);

    await tap(myInfoTab.x, myInfoTab.y, '내 정보 탭');
    await wait(2000);
    await screenshot('09_my_info');

    // ── Step 10. "님, 환영합니다!" 텍스트로 로그인 확인
    console.log('[로그인] Step 10: 로그인 확인 (환영 메시지 탐색)');
    const dumpXml4 = await getUiDump(adb, prefix);
    const isLoggedIn = /님, 환영합니다/.test(dumpXml4);
    if (!isLoggedIn) throw new Error('로그인 확인 실패 - 환영 메시지를 찾을 수 없어요');
    console.log('[로그인] ✅ 로그인 확인 완료 - 환영 메시지 감지');

    // ── Step 11. 호스트 계정인 경우 → 호스트 모드 버튼 → 계약 탭
    if (role === 'host') {
      console.log('[로그인] Step 11: 호스트 모드 버튼 탐색');

      // 내 정보 화면 스크롤 → 호스트 모드 버튼 탐색
      const screenSize = await new Promise((resolve) => {
        exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
          const m = stdout?.match(/(\d+)x(\d+)/);
          resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
        });
      });
      const cx = Math.floor(screenSize.w / 2);

      // 하단 스크롤
      for (let i = 0; i < 3; i++) {
        await new Promise((resolve) => {
          exec(`${adb} ${prefix} shell input swipe ${cx} ${Math.floor(screenSize.h * 0.7)} ${cx} ${Math.floor(screenSize.h * 0.2)} 400`, () => resolve());
        });
        await wait(400);
      }

      const dumpXml5 = await getUiDump(adb, prefix);
      const hostModeBtn = parseBoundsCenter(dumpXml5,
        /(<node[^>]*text="호스트 모드"[^>]*>)/,
        /(<node[^>]*content-desc="호스트 모드[^"]*"[^>]*>)/
      );
      if (!hostModeBtn) {
        console.log('[로그인] 호스트 모드 버튼 없음 → 이미 호스트 모드, 계약 탭으로 이동');
      } else {
        console.log(`[로그인] 호스트 모드 버튼: (${hostModeBtn.x}, ${hostModeBtn.y})`);
        await new Promise((resolve, reject) => {
          exec(`${adb} ${prefix} shell input tap ${hostModeBtn.x} ${hostModeBtn.y}`, (err) =>
            err ? reject(new Error(`tap 실패: ${err.message}`)) : resolve()
          );
        });
        await wait(3000);
        await screenshot('11_host_mode');
      }

      // ── Step 12. 계약 탭 tap
      console.log('[로그인] Step 12: 계약 탭 tap');
      const dumpXml6 = await getUiDump(adb, prefix);
      const contractTab = parseBoundsCenter(dumpXml6,
        /(<node[^>]*text="계약"[^>]*>)/,
        /(<node[^>]*content-desc="계약[^"]*"[^>]*>)/
      );
      if (!contractTab) throw new Error('계약 탭을 찾을 수 없어요');
      console.log(`[로그인] 계약 탭: (${contractTab.x}, ${contractTab.y})`);

      await new Promise((resolve, reject) => {
        exec(`${adb} ${prefix} shell input tap ${contractTab.x} ${contractTab.y}`, (err) =>
          err ? reject(new Error(`tap 실패: ${err.message}`)) : resolve()
        );
      });
      await wait(4000);
      await screenshot('12_contract_tab');
      console.log('[로그인] ✅ 호스트 모드 계약 탭 진입 완료');
    }

    return { success: true, permGranted: permResult.granted, debugDir };

  } catch (err) {
    throw err;
  }
}

// ============================================================
// 메시지 감지: "!로그인"
// ============================================================
app.message(/^!(stg|dev|prod)\s+로그인\s+(게스트|호스트)$/i, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const envAlias = context.matches[1].toLowerCase();
  const role    = context.matches[2] === '게스트' ? 'guest' : 'host';
  const account = ACCOUNTS[role];
  const envConf = ENV_CONFIG[envAlias];
  if (!envConf) return say({ text: `❌ 지원하지 않는 환경이에요: ${envAlias}`, thread_ts: message.ts });
  const envKey  = envConf.envKey;
  const packageName = ANDROID_PACKAGES[envKey];

  if (!packageName) {
    return say({ text: `❌ 지원하지 않는 환경이에요: ${envKey}`, thread_ts: message.ts });
  }

  console.log(`[로그인TC] ${role} (${account.device}) by ${message.user}`);

  // 디바이스 확인
  const devices = getConnectedDevices();
  if (!devices.includes(account.device)) {
    return say({ text: `❌ ${role === 'guest' ? '게스트' : '호스트'} 단말(\`${account.device}\`)이 연결되지 않았어요.`, thread_ts: message.ts });
  }

  if (!acquireLock()) {
    return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });
  }

  const loadingMsg = await say({ text: `🔐 로그인 테스트 시작 중... (\`${envKey}\`)`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });

  const startTime = Date.now();

  try {
    const result = await adbLoginFlow(packageName, account.device, account.email, account.password, role);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const permText = result.permGranted ? '🔔 알림 권한 허용 완료\n' : '';

    // 스크린샷 + 완료 메시지 전송 (호스트는 12_contract_tab 추가)
    const debugDir = result.debugDir;
    const uploads = [];
    if (debugDir) {
      const steps = role === 'host'
        ? [
            ['05_after_email_input', '📧 이메일 입력 확인'],
            ['09_my_info',           '👤 로그인 성공 확인'],
            ['12_contract_tab',      '📋 계약 관리 화면 진입'],
          ]
        : [
            ['05_after_email_input', '📧 이메일 입력 확인'],
            ['09_my_info',           '👤 로그인 성공 확인'],
          ];
      for (const [stepName, comment] of steps) {
        const filePath = `${debugDir}/${stepName}.png`;
        if (fs.existsSync(filePath)) uploads.push({ filePath, stepName, comment });
      }
    }

    if (uploads.length > 0) {
      try {
        await reply(
          `✅ 로그인 TC 완료!\n` +
          `🌐 환경: \`${envKey}\`\n` +
          `${permText}` +
          `⏱️ 소요시간: ${elapsed}초`
        );
        for (const u of uploads) {
          await app.client.files.uploadV2({
            channel_id: message.channel,
            thread_ts:  loadingMsg.ts,
            file:       fs.createReadStream(u.filePath),
            filename:   `${u.stepName}.png`,
            title:      u.comment,
          });
          console.log(`[슬랙 업로드] ${u.stepName} 완료`);
        }
      } catch (e) {
        console.log('[슬랙 업로드 실패]', e.message, JSON.stringify(e.data));
      }
    } else {
      await reply(
        `✅ 로그인 TC 완료!\n` +
        `🌐 환경: \`${envKey}\`\n` +
        `${permText}` +
        `⏱️ 소요시간: ${elapsed}초`
      );
    }

  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error('[로그인TC 오류]', err.message);
    await reply(`❌ 로그인 TC 실패! (${elapsed}초)\n오류: ${err.message}`);
  } finally {
    releaseLock();
  }
});


// ============================================================
// 호스트 예약 승인 TC 자동화 함수
// ============================================================
async function adbHostApprovalFlow(device, contractNo = null, envKey = 'android-staging') {
  const adb    = FIREBASE_CONFIG.ADB_PATH;
  const prefix = device ? `-s ${device}` : '';
  const packageName = ANDROID_PACKAGES[envKey] || ANDROID_PACKAGES['android-staging'];

  const debugTs  = Date.now();
  const debugShots = process.env.DEBUG_SCREENSHOTS === 'true';
  const debugDir = debugShots ? `${os.homedir()}/Desktop/host_approval_${debugTs}` : null;
  if (debugDir) fs.mkdirSync(debugDir, { recursive: true });

  const screenshot = (stepName) => {
    if (!debugShots) return Promise.resolve();
    return new Promise((resolve) => {
      const src  = `/sdcard/debug_host_${stepName}.png`;
      const dest = `${debugDir}/${stepName}.png`;
      exec(`${adb} ${prefix} shell screencap -p ${src} && ${adb} ${prefix} pull ${src} ${dest}`,
        (err) => { console.log(err ? `[호스트승인] 스크린샷 실패(${stepName})` : `[호스트승인] ${dest}`); resolve(); }
      );
    });
  };

  const tap = (x, y, desc) => new Promise((resolve, reject) => {
    console.log(`[호스트승인] tap (${x}, ${y}) - ${desc}`);
    exec(`${adb} ${prefix} shell input tap ${x} ${y}`, (err) =>
      err ? reject(new Error(`tap 실패 (${desc}): ${err.message}`)) : resolve()
    );
  });

  // ── Step 0. 화면 깨우기 + 잠금 해제 + 앱 실행 보장
  await wakeUpDevice(device);
  await wait(500);
  await ensureAppRunning(packageName, device);
  await screenshot('01_launched');

  // ── Step 1. 앱 상태 확인
  console.log('[호스트승인] Step 1: 앱 상태 확인');

  // ── Step 2. 현재 화면 확인
  console.log('[호스트승인] Step 2: 현재 화면 확인');
  const dumpCurrent = await getUiDump(adb, prefix);
  const isOnContractPage = dumpCurrent.includes('계약 관리') || dumpCurrent.includes('계약 요청');
  const isGuestMode = dumpCurrent.includes('호스트 모드');

  if (dumpCurrent.includes('할 일')) {
    // 호스트 홈화면 확인 → 계약 탭 바로 tap
    console.log('[호스트승인] 호스트 홈화면 → 계약 탭 tap');
    const dumpHome = await getUiDump(adb, prefix);
    const contractTabHome = parseBoundsCenter(dumpHome,
      /(<node[^>]*text="계약"[^>]*>)/,
      /(<node[^>]*content-desc="계약[^"]*"[^>]*>)/
    );
    if (!contractTabHome) throw new Error('계약 탭을 찾을 수 없어요');
    await tap(contractTabHome.x, contractTabHome.y, '계약 탭');
    await wait(4000);
    await screenshot('02_contract_management');
  } else {
    // 호스트 홈화면 아님 → 무조건 재실행
    console.log('[호스트승인] 홈화면 아님 → 앱 재실행');
    await new Promise((resolve) => {
      exec(`${adb} ${prefix} shell am force-stop ${packageName}`, () => resolve());
    });
    await wait(1000);
    await new Promise((resolve, reject) => {
      exec(
        `${adb} ${prefix} shell monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`,
        (err, stdout, stderr) => {
          const out = stdout + stderr;
          (err || out.includes('error') || out.includes('Exception'))
            ? reject(new Error(`앱 실행 실패: ${out}`)) : resolve();
        }
      );
    });
    await wait(3000);
    await screenshot('02_launched');

    // 재실행 후 게스트 모드 체크 (찜/리브후기 탭 존재 여부)
    const dumpAfterLaunch = await getUiDump(adb, prefix);
    const isGuestModeByTab = dumpAfterLaunch.includes('찜') || dumpAfterLaunch.includes('리브후기');
    if (isGuestModeByTab) {
      console.log('[호스트승인] 게스트 모드 → 호스트 모드 전환');
      const screenSize = await new Promise((resolve) => {
        exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
          const m = stdout?.match(/(\d+)x(\d+)/);
          resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
        });
      });
      const cx = Math.floor(screenSize.w / 2);
      const dumpA = await getUiDump(adb, prefix);
      const myInfoTab = parseBoundsCenter(dumpA,
        /(<node[^>]*text="내 정보"[^>]*>)/,
        /(<node[^>]*content-desc="내 정보[^"]*"[^>]*>)/
      );
      if (!myInfoTab) throw new Error('내 정보 탭을 찾을 수 없어요');
      await tap(myInfoTab.x, myInfoTab.y, '내 정보 탭');
      await wait(2000);
      for (let i = 0; i < 3; i++) {
        await new Promise((resolve) => {
          exec(`${adb} ${prefix} shell input swipe ${cx} ${Math.floor(screenSize.h * 0.7)} ${cx} ${Math.floor(screenSize.h * 0.2)} 400`, () => resolve());
        });
        await wait(400);
      }
      const dumpB = await getUiDump(adb, prefix);
      const hostModeBtn = parseBoundsCenter(dumpB,
        /(<node[^>]*text="호스트 모드"[^>]*>)/,
        /(<node[^>]*content-desc="호스트 모드[^"]*"[^>]*>)/
      );
      if (!hostModeBtn) throw new Error('호스트 모드 버튼을 찾을 수 없어요');
      await tap(hostModeBtn.x, hostModeBtn.y, '호스트 모드');
      await wait(3000);
      await screenshot('03_host_mode');
    }

    // 계약 탭 tap
    const dumpFinal = await getUiDump(adb, prefix);
    const contractTab = parseBoundsCenter(dumpFinal,
      /(<node[^>]*text="계약"[^>]*>)/,
      /(<node[^>]*content-desc="계약[^"]*"[^>]*>)/
    );
    if (!contractTab) throw new Error('계약 탭을 찾을 수 없어요');
    await tap(contractTab.x, contractTab.y, '계약 탭');
    await wait(4000);
    await screenshot('03_contract_management');
  }

  // ── Step 3. 계약 요청 탭 선택
  console.log('[호스트승인] Step 3: 계약 요청 탭 선택');
  const dump2 = await getUiDump(adb, prefix);
  if (dump2.includes('검색어를 입력해 주세요')) {
    console.log('[호스트승인] 검색 팝업 감지 → 닫기');
    const closeBtn = parseBoundsCenter(dump2,
      /(<node[^>]*text="X"[^>]*>)/,
      /(<node[^>]*content-desc="닫기[^"]*"[^>]*>)/
    );
    if (closeBtn) await tap(closeBtn.x, closeBtn.y, '검색 팝업 닫기');
    else await new Promise((resolve) => { exec(`${adb} ${prefix} shell input keyevent 4`, () => resolve()); });
    await wait(1000);
  }
  const screenSizeReq = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
      const m = stdout?.match(/(\d+)x(\d+)/);
      resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
    });
  });
  const reqX = Math.floor(screenSizeReq.w * 0.24);
  const reqY = Math.floor(screenSizeReq.h * 0.151);
  await tap(reqX, reqY, '계약 요청 탭');
  await wait(5000);
  await screenshot('04_contract_request_tab');

  // ── Step 4. 계약 요청 건 tap
  console.log('[호스트승인] Step 4: 계약 요청 건 선택');
  const dump3 = await getUiDump(adb, prefix);
  const contractIdx = dump3.indexOf(contractNo || 'QA 오토 테스트 숙소');
  console.log('[호스트승인] 계약 목록 dump 일부:', dump3.substring(Math.max(0, contractIdx - 100), contractIdx + 300));
  let firstItem;
  if (contractNo) {
    firstItem = parseBoundsCenter(dump3,
      new RegExp(`(<node[^>]*content-desc="[^"]*계약 번호: ${contractNo}[^"]*"[^>]*>)`),
      new RegExp(`(<node[^>]*text="[^"]*계약 번호: ${contractNo}[^"]*"[^>]*>)`)
    );
    console.log(`[호스트승인] 계약번호 ${contractNo}로 검색: ${firstItem ? '찾음' : '못찾음'}`);
  }
  // fallback: 계약 요청 탭 첫 번째 항목 좌표 tap
  if (!firstItem) {
    console.log('[호스트승인] 계약번호로 못 찾음 → 화면 상단 첫 번째 항목 tap');
    const screenSizeFb = await new Promise((resolve) => {
      exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
        const m = stdout?.match(/(\d+)x(\d+)/);
        resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
      });
    });
    firstItem = { x: Math.floor(screenSizeFb.w / 2), y: Math.floor(screenSizeFb.h * 0.35) };
  }
  if (!firstItem) throw new Error('계약 요청 건을 찾을 수 없어요');
  await tap(firstItem.x, firstItem.y, '계약 요청 건');
  await wait(2000);
  await screenshot('05_contract_detail');

  // ── Step 5. 계약 수락 버튼 tap
  console.log('[호스트승인] Step 5: 계약 수락 버튼 tap');
  const dump4 = await getUiDump(adb, prefix);
  const acceptBtn = parseBoundsCenter(dump4,
    /(<node[^>]*text="계약 수락"[^>]*>)/,
    /(<node[^>]*content-desc="계약 수락[^"]*"[^>]*>)/
  );
  if (!acceptBtn) throw new Error('계약 수락 버튼을 찾을 수 없어요');
  await tap(acceptBtn.x, acceptBtn.y, '계약 수락');
  await wait(2000);

  // ── Step 6. 계약 내역 확인 팝업 → 계약 수락
  console.log('[호스트승인] Step 6: 계약 내역 확인 팝업 → 계약 수락');
  const dump5 = await getUiDump(adb, prefix);
  const screenSizeAccept = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
      const m = stdout?.match(/(\d+)x(\d+)/);
      resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
    });
  });
  if (dump5.includes('계약 내역을 확인하셨나요') || dump5.includes('계약 수락')) {
    const popupX = Math.floor(screenSizeAccept.w * 0.688);
    const popupY = Math.floor(screenSizeAccept.h * 0.584);
    await tap(popupX, popupY, '팝업 계약 수락');
    await wait(5000); // 수락됐습니다 팝업 뜨기까지 대기
    // '수락됐습니다' 팝업 → 확인 버튼 (Flutter라 dump 탐지 불가 → 고정 좌표)
    await tap(880, 1358, '수락됐습니다 확인');
    await wait(2000);
  }
  await screenshot('06_after_accept');

  console.log('[호스트승인] ✅ 예약 승인 완료!');
  return { success: true, debugDir };
}

// ============================================================
// 메시지 감지: "!호스트 계약승인"
// 호스트 계약 관리 화면에서 가장 최근 계약 요청 건 선택 → 계약 수락
// ============================================================
app.message(/^!호스트 계약승인(?:\s+(\d+))?$/, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const hostDevice = process.env.ADB_HOST_DEVICE;
  const devices = getConnectedDevices();
  const device = hostDevice ? devices.find(d => d === hostDevice) || devices[0] : devices[0];

  if (!device) {
    return say({ text: '❌ 연결된 Android 디바이스가 없어요.', thread_ts: message.ts });
  }

  if (!acquireLock()) {
    return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });
  }

  const contractNo = context.matches[1] || null;
  const loadingMsg = await say({ text: `🏠 호스트 예약 승인 TC 진행 중...`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });
  const startTime = Date.now();

  try {
    const result = await adbHostApprovalFlow(device, contractNo);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    await reply(
      `✅ 호스트 예약 승인 TC 완료!\n` +
      `⏱️ 소요시간: ${elapsed}초`
    );

    if (result.debugDir) {
      const filePath = `${result.debugDir}/06_after_accept.png`;
      if (fs.existsSync(filePath)) {
        await app.client.files.uploadV2({
          channel_id: message.channel,
          thread_ts:  loadingMsg.ts,
          file:       fs.createReadStream(filePath),
          filename:   '06_after_accept.png',
          title:      '✅ 호스트 예약 승인 완료',
        }).catch(e => console.log('[슬랙 업로드 실패]', e.message));
      }
    }
  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error('[호스트승인TC 오류]', err.stack || err.message);
    await reply(`❌ 호스트 예약 승인 TC 실패! (${elapsed}초)\n오류: ${err.message}`);
  } finally {
    releaseLock();
  }
});

// ============================================================
// 메시지 감지: "!stg/dev/prod 계약요청 [숙소ID] + 계약승인 (+ 무통장입금)"
// 게스트 예약 요청 → 계약번호 파싱 → 호스트 예약 승인 → (선택) 무통장 입금 요청
// ============================================================
app.message(/^!(stg|dev|prod)\s+계약요청\s+(\d+)\s*\+\s*계약승인(\s*\+\s*무통장입금)?$/, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const envAlias         = context.matches[1].toLowerCase();
  const accommodationId  = context.matches[2];
  const includeBankTransfer = !!context.matches[3];
  const envConf = ENV_CONFIG[envAlias];
  if (!envConf) return say({ text: `❌ 지원하지 않는 환경이에요: ${envAlias}`, thread_ts: message.ts });

  const guestDevice = process.env.ADB_GUEST_DEVICE;
  const hostDevice  = process.env.ADB_HOST_DEVICE;
  const devices = getConnectedDevices();
  const gDevice = guestDevice ? devices.find(d => d === guestDevice) || devices[0] : devices[0];
  const hDevice = hostDevice  ? devices.find(d => d === hostDevice)  || devices[1] || devices[0] : devices[1] || devices[0];

  if (!gDevice) return say({ text: '❌ 게스트 단말이 연결되지 않았어요.', thread_ts: message.ts });
  if (!hDevice) return say({ text: '❌ 호스트 단말이 연결되지 않았어요.', thread_ts: message.ts });

  if (!acquireLock()) {
    return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });
  }

  const tcName = includeBankTransfer ? '계약요청+호스트 승인+무통장입금 요청' : '계약요청+호스트 승인';
  const loadingMsg = await say({ text: `📋 ${tcName} TC 진행 중... (숙소 ID: ${accommodationId})`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });
  const startTime = Date.now();

  try {
    // ── 1. 게스트 예약 요청
    console.log('[통합TC] 게스트 계약 요청 시작');
    const nights = 6, adultCount = 1, childCount = 0, infantCount = 0;
    const bookingResult = await adbBookingRequestFlow(gDevice, accommodationId, envConf.envKey, nights, adultCount, childCount, infantCount);
    const contractNo = bookingResult.contractNo;
    console.log(`[통합TC] 게스트 계약 요청 완료 - 계약번호: ${contractNo}`);

    // 가격 검증 메시지 슬랙 전송
    if (bookingResult.priceVerifyMsg) {
      await app.client.chat.postMessage({
        channel:   message.channel,
        thread_ts: loadingMsg.ts,
        text:      bookingResult.priceVerifyMsg,
        mrkdwn:    true,
      });
    }

    // ── 2. 호스트 예약 승인
    console.log('[통합TC] 호스트 계약 승인 시작');
    const approvalResult = await adbHostApprovalFlow(hDevice, contractNo, envConf.envKey);
    console.log('[통합TC] 호스트 계약 승인 완료');

    // ── 3. (선택) 무통장 입금 요청
    if (includeBankTransfer) {
      console.log('[통합TC] 무통장 입금 요청 시작');
      await reply(`📋 ${tcName} TC 진행 중...\n✅ 계약요청+승인 완료 | 💳 무통장 입금 요청 중...`);
      await wait(2000); // 호스트 승인 후 게스트 앱 상태 반영 대기
      await adbBankTransferPaymentFlow(gDevice, contractNo, envConf);
      console.log('[통합TC] 무통장 입금 요청 완료');
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[통합TC] ✅ 완료! 숙소 ID: ${accommodationId} | 계약번호: ${contractNo} | ${elapsed}초`);

    await reply(
      `✅ ${tcName} TC 완료!\n` +
      `🏠 숙소 ID: \`${accommodationId}\`  |  📋 계약번호: \`${contractNo}\`\n` +
      `⏱️ 소요시간: ${elapsed}초`
    );

    // 호스트 승인 스크린샷 업로드 (슬랙 활성화 시에만)
    if (approvalResult.debugDir && typeof loadingMsg !== 'undefined') {
      const filePath = `${approvalResult.debugDir}/06_after_accept.png`;
      if (fs.existsSync(filePath)) {
        try {
          await app.client.files.uploadV2({
            channel_id: message.channel,
            thread_ts:  loadingMsg.ts,
            file:       fs.createReadStream(filePath),
            filename:   '06_after_accept.png',
            title:      '✅ 호스트 예약 승인 완료',
          });
        } catch (e) {
          console.log('[통합TC 업로드 실패]', e.message);
        }
      }
    }

  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error('[통합TC 오류]', err.stack || err.message);
    await reply(`❌ ${tcName} TC 실패! (${elapsed}초)\n오류: ${err.message}`);
  } finally {
    releaseLock();
  }
});


// ============================================================
// 무통장 결제 TC 자동화 함수
// ============================================================
async function adbBankTransferPaymentFlow(deviceId, contractNo = null, envConf = null) {
  const adb    = FIREBASE_CONFIG.ADB_PATH;
  const prefix = deviceId ? `-s ${deviceId}` : '';
  const envKey = envConf?.envKey || 'android-staging';
  const packageName = ANDROID_PACKAGES[envKey];

  const debugTs  = Date.now();
  const debugShots = process.env.DEBUG_SCREENSHOTS === 'true';
  const debugDir = debugShots ? `${os.homedir()}/Desktop/payment_bank_${debugTs}` : null;
  if (debugDir) fs.mkdirSync(debugDir, { recursive: true });

  const screenshot = (stepName) => {
    if (!debugShots) return Promise.resolve();
    return new Promise((resolve) => {
      const src  = `/sdcard/debug_payment_${stepName}.png`;
      const dest = `${debugDir}/${stepName}.png`;
      exec(`${adb} ${prefix} shell screencap -p ${src} && ${adb} ${prefix} pull ${src} ${dest}`,
        (err) => { console.log(err ? `[무통장결제] 스크린샷 실패(${stepName})` : `[무통장결제] ${dest}`); resolve(); }
      );
    });
  };

  const tap = (x, y, desc) => new Promise((resolve, reject) => {
    console.log(`[무통장결제] tap (${x}, ${y}) - ${desc}`);
    exec(`${adb} ${prefix} shell input tap ${x} ${y}`, (err) =>
      err ? reject(new Error(`tap 실패 (${desc}): ${err.message}`)) : resolve()
    );
  });

  const swipe = (x1, y1, x2, y2, duration = 400) => new Promise((resolve) => {
    exec(`${adb} ${prefix} shell input swipe ${x1} ${y1} ${x2} ${y2} ${duration}`, () => resolve());
  });

  // 화면 해상도
  const screenSize = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
      const m = stdout?.match(/(\d+)x(\d+)/);
      resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
    });
  });
  const cx = Math.floor(screenSize.w / 2);

  // ── Step 0. IME 설정 + 화면 깨우기
  const originalIme = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell settings get secure default_input_method`, (err, stdout) => {
      resolve(stdout?.trim() || '');
    });
  });
  console.log(`[무통장입금] IME 전환: ${originalIme} → ADBKeyboard`);
  await new Promise((resolve) => { exec(`${adb} ${prefix} shell ime set com.android.adbkeyboard/.AdbIME`, () => resolve()); });
  await wait(300);

  await wakeUpDevice(deviceId);
  await wait(500);

  // ── Step 0-1. 앱 상태 확인 (게스트 홈화면 아니면 재실행)
  console.log('[무통장입금] Step 0-1: 앱 상태 확인');
  const foregroundPkg = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell dumpsys window | grep mCurrentFocus`, (err, stdout) => {
      const m = stdout?.match(/\{[^ ]+ [^ ]+ ([^\/}]+)/);
      resolve(m ? m[1].trim() : '');
    });
  });
  console.log(`[무통장입금] 포그라운드: "${foregroundPkg}"`);

  const relaunchApp = async () => {
    await adbForceStop(packageName, deviceId).catch(() => {});
    await wait(800);
    await new Promise((resolve, reject) => {
      exec(
        `${adb} ${prefix} shell monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`,
        (err, stdout, stderr) => {
          const out = stdout + stderr;
          (err || out.includes('error') || out.includes('Exception'))
            ? reject(new Error(`앱 실행 실패: ${out}`)) : resolve();
        }
      );
    });
    await adbWaitForForeground(packageName, deviceId, 15000);
    await wait(3000);
  };

  if (foregroundPkg !== packageName) {
    console.log('[무통장입금] 앱 미실행 → 실행');
    await relaunchApp();
  } else {
    const dumpCheck = await getUiDump(adb, prefix);
    if (!dumpCheck.includes('동네 · 주변 장소로 검색')) {
      console.log('[무통장입금] 게스트 홈화면 아님 → 재실행');
      await relaunchApp();
    } else {
      console.log('[무통장입금] 게스트 홈화면 확인');
    }
  }

  // ── Step 1~2. 계약 상세 진입
  // contractNo가 있으면 딥링크로 바로 진입, 없으면 계약 탭 → 진행중 건 선택
  if (false) {
    // 딥링크 방식 비활성 (WebView 흰화면 이슈)
  } else {
    console.log('[무통장결제] Step 1: 계약 탭 tap');
    const dump1 = await getUiDump(adb, prefix);
    const contractTab = parseBoundsCenter(dump1,
      /(<node[^>]*text="계약"[^>]*>)/,
      /(<node[^>]*content-desc="계약[^"]*"[^>]*>)/
    );
    if (!contractTab) throw new Error('계약 탭을 찾을 수 없어요');
    await tap(contractTab.x, contractTab.y, '계약 탭');
    await wait(2000);

    console.log('[무통장결제] Step 2: 계약 진행중 건 선택');
    const dump2 = await getUiDump(adb, prefix);
    const contractItem = parseBoundsCenter(dump2,
      /(<node[^>]*text="계약 진행중"[^>]*>)/,
      /(<node[^>]*content-desc="[^"]*계약 진행중[^"]*"[^>]*clickable="true"[^>]*>)/
    );
    if (!contractItem) throw new Error('계약 진행중 건을 찾을 수 없어요');
    await tap(contractItem.x, contractItem.y, '계약 진행중 건');
    for (let i = 0; i < 15; i++) {
      const dumpCheck = await getUiDump(adb, prefix);
      if (dumpCheck.includes('무통장 입금') || dumpCheck.includes('결제하기') || dumpCheck.includes('현금 영수증')) {
        console.log(`[무통장결제] 계약 상세 로딩 완료 (${i + 1}초)`);
        break;
      }
      console.log(`[무통장결제] 계약 상세 로딩 대기 중... (${i + 1}/15)`);
      await wait(1000);
    }
  }
  await screenshot('02_contract_detail');

  // 계약 상세에서 게스트 이름 파싱 (예금주명으로 사용)
  const dump2b = await getUiDump(adb, prefix);
  const guestNameMatch = dump2b.match(/게스트 이름: ([^<"]+)/);
  const guestName = process.env.GUEST_NAME || '김춘자';
  console.log(`[무통장입금] 게스트 이름: ${guestName}`);

  // ── Step 3. 하단 스크롤
  console.log('[무통장결제] Step 3: 하단 스크롤');
  for (let i = 0; i < 3; i++) {
    await swipe(cx, Math.floor(screenSize.h * 0.7), cx, Math.floor(screenSize.h * 0.2));
    await wait(500);
  }
  await screenshot('03_scrolled');

  // ── Step 4. 무통장 입금 선택
  console.log('[무통장결제] Step 4: 무통장 입금 선택');
  const dump3 = await getUiDump(adb, prefix);
  const bankTransferBtn = parseBoundsCenter(dump3,
    /(<node[^>]*text="무통장 입금"[^>]*>)/,
    /(<node[^>]*content-desc="무통장 입금[^"]*"[^>]*>)/
  );
  if (!bankTransferBtn) throw new Error('무통장 입금 버튼을 찾을 수 없어요');
  await tap(bankTransferBtn.x, bankTransferBtn.y, '무통장 입금');
  await wait(1000);
  await screenshot('04_bank_transfer_selected');

  // ── Step 5. 환불/보증금 반환 계좌 입력
  console.log('[무통장결제] Step 5: 은행 선택 → 예금주명 → 계좌번호 → 저장');

  // 은행 드롭박스 tap
  const dump4 = await getUiDump(adb, prefix);
  const bankDropdown = parseBoundsCenter(dump4,
    /(<node[^>]*text="은행을 선택해 주세요"[^>]*>)/,
    /(<node[^>]*content-desc="은행을 선택해 주세요[^"]*"[^>]*>)/
  );
  if (!bankDropdown) throw new Error('은행 드롭박스를 찾을 수 없어요');
  await tap(bankDropdown.x, bankDropdown.y, '은행 드롭박스');
  await wait(1500);
  await screenshot('05a_bank_dropdown');

  // IBK기업은행 선택
  const dump5 = await getUiDump(adb, prefix);
  const ibkBank = parseBoundsCenter(dump5,
    /(<node[^>]*text="IBK기업은행"[^>]*>)/,
    /(<node[^>]*content-desc="IBK기업은행[^"]*"[^>]*>)/
  );
  if (!ibkBank) throw new Error('IBK기업은행을 찾을 수 없어요');
  await tap(ibkBank.x, ibkBank.y, 'IBK기업은행');
  await wait(1000);
  await screenshot('05b_bank_selected');

  // 예금주명 입력
  const dump6 = await getUiDump(adb, prefix);
  const nameField = parseBoundsCenter(dump6,
    /(<node[^>]*text="본인 실명을 입력해 주세요"[^>]*>)/,
    /(<node[^>]*hint="본인 실명을 입력해 주세요"[^>]*>)/
  );
  if (!nameField) throw new Error('예금주명 입력 필드를 찾을 수 없어요');
  await tap(nameField.x, nameField.y, '예금주명 필드');
  await wait(500);
  await new Promise((resolve, reject) => {
    exec(`${adb} ${prefix} shell am broadcast -a ADB_INPUT_TEXT --es msg "${guestName}"`, (err) =>
      err ? reject(new Error(`예금주명 입력 실패: ${err.message}`)) : resolve()
    );
  });
  await wait(300);
  // 키보드 닫기
  await new Promise((resolve) => { exec(`${adb} ${prefix} shell input keyevent 111`, () => resolve()); });
  await wait(800);

  // 위로 스크롤해서 계좌번호 필드를 화면 중앙으로
  const scrollCx = Math.floor(screenSize.w / 2);
  await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell input swipe ${scrollCx} ${Math.floor(screenSize.h * 0.5)} ${scrollCx} ${Math.floor(screenSize.h * 0.2)} 400`, () => resolve());
  });
  await wait(800);

  // 계좌번호 필드 dump 재취득
  const dump7 = await getUiDump(adb, prefix);
  const accountField = parseBoundsCenter(dump7,
    /(<node[^>]*resource-id=":r5:"[^>]*>)/,
    /(<node[^>]*hint="-를 제외하고 입력해 주세요"[^>]*>)/
  );
  if (!accountField) throw new Error('계좌번호 입력 필드를 찾을 수 없어요');
  console.log('[무통장입금] 계좌번호 필드 좌표: (' + accountField.x + ', ' + accountField.y + ')');
  await tap(accountField.x, accountField.y, '계좌번호 필드');
  await wait(1000); // 키보드 올라올 때까지 대기
  // 숫자는 input text로 직접 입력 (ADBKeyboard 불필요)
  await new Promise((resolve, reject) => {
    exec(`${adb} ${prefix} shell input text "1010101010"`, (err) =>
      err ? reject(new Error(`계좌번호 입력 실패: ${err.message}`)) : resolve()
    );
  });
  await wait(500);
  // 키보드 닫기
  await new Promise((resolve) => { exec(`${adb} ${prefix} shell input keyevent 111`, () => resolve()); });
  await wait(800);
  await wait(500);

  // 저장 버튼 tap
  const dump8 = await getUiDump(adb, prefix);
  const saveBtn = parseBoundsCenter(dump8,
    /(<node[^>]*text="저장"[^>]*>)/,
    /(<node[^>]*content-desc="저장[^"]*"[^>]*>)/
  );
  if (!saveBtn) throw new Error('저장 버튼을 찾을 수 없어요');
  await tap(saveBtn.x, saveBtn.y, '저장');
  await wait(1500);
  await screenshot('05c_account_saved');

  // ── Step 6. 결제하기 버튼 tap
  console.log('[무통장결제] Step 6: 결제하기 버튼 tap');
  const dump9 = await getUiDump(adb, prefix);
  const payBtn = parseBoundsCenter(dump9,
    /(<node[^>]*text="결제하기"[^>]*>)/,
    /(<node[^>]*content-desc="결제하기[^"]*"[^>]*>)/
  );
  // y < 200 이면 개발메뉴 영역으로 간주 → 화면 하단 고정
  const payX = (payBtn && payBtn.y > 200) ? payBtn.x : Math.floor(screenSize.w * 0.5);
  const payY = (payBtn && payBtn.y > 200) ? payBtn.y : Math.floor(screenSize.h * 0.905);
  console.log(`[무통장결제] 결제하기 버튼: (${payX}, ${payY}) ${payBtn ? 'UI dump' : '좌표 fallback'}`);
  await tap(payX, payY, '결제하기');
  await wait(3000);
  await screenshot('06_after_payment');

  // 에러 팝업 감지 (500 에러, 잘못된 접근 등)
  const dumpFinal = await getUiDump(adb, prefix);
  const errorTexts = ['잘못된 접근', '오류가 발생', '실패했습니다', '서버 오류', '500', '일시적인 오류', '다시 시도'];
  const foundError = errorTexts.find(t => dumpFinal.includes(t));
  if (foundError) throw new Error(`무통장 입금 요청 실패 — 에러 감지: "${foundError}"`);



  // 에러 팝업 감지 (500 에러, 잘못된 접근 등)
  console.log('[무통장결제] ✅ 무통장 결제 완료!');
  return { success: true, debugDir };
}

// ============================================================
// 메시지 감지: "!무통장 입금"
// ============================================================
app.message(/^!무통장 입금$/, async ({ message, say }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const guestDevice = process.env.ADB_GUEST_DEVICE;
  const devices = getConnectedDevices();
  const device = guestDevice ? devices.find(d => d === guestDevice) || devices[0] : devices[0];

  if (!device) {
    return say({ text: '❌ 연결된 Android 디바이스가 없어요.', thread_ts: message.ts });
  }

  if (!acquireLock()) {
    return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });
  }

  // TODO: 테스트 완료 후 슬랙 알림 주석 해제
  const loadingMsg = await say({ text: `💳 무통장 입금 요청 TC 진행 중...`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });
  const startTime = Date.now();

  try {
    const result = await adbBankTransferPaymentFlow(device);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[무통장결제TC] ✅ 완료! | ${elapsed}초`);
    await reply(`✅ 무통장 입금 요청 TC 완료!\n⏱️ 소요시간: ${elapsed}초`);
    if (result?.debugDir) {
      const filePath = `${result.debugDir}/06_after_payment.png`;
      if (fs.existsSync(filePath)) {
        try {
          await app.client.files.uploadV2({
            channel_id: message.channel,
            thread_ts:  loadingMsg.ts,
            file:       fs.createReadStream(filePath),
            filename:   '06_after_payment.png',
            title:      '💳 무통장 입금 요청 완료',
          });
        } catch (e) { console.log('[무통장TC 업로드 실패]', e.message); }
      }
    }
  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error('[무통장결제TC 오류]', err.stack || err.message);
    await reply(`❌ 무통장 입금 요청 TC 실패! (${elapsed}초)\n오류: ${err.message}`);
  } finally {
    releaseLock();
  }
});


// ============================================================
// 메시지 감지: "!무선연결 [IP]" 또는 "!무선연결 [IP:PORT]"
// 무선 ADB 연결 자동화
// ============================================================
app.message(/^!무선연결$/, async ({ message, say }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const input  = FIREBASE_CONFIG.DEVICE_IP;
  if (!input) {
    return say({ text: '❌ `ADB_DEVICE_IP` 가 env.txt에 설정되지 않았어요.', thread_ts: message.ts });
  }
  const target = input.includes(':') ? input : `${input}:5555`;
  const adb    = FIREBASE_CONFIG.ADB_PATH;

  const loadingMsg = await say({
    text: `🔌 무선 ADB 연결 시도 중...`,
    thread_ts: message.ts,
  });
  const reply = (text) => app.client.chat.update({
    channel: message.channel,
    ts:      loadingMsg.ts,
    text,
  });

  try {
    // adb connect
    const connectResult = await new Promise((resolve, reject) => {
      exec(`${adb} connect ${target}`, { timeout: 10000 }, (err, stdout, stderr) => {
        const out = (stdout + stderr).trim();
        if (err) reject(new Error(out || err.message));
        else resolve(out);
      });
    });

    // 연결 실패 메시지 감지 ("failed", "unable to connect" 등)
    const failed = /failed|unable|error|refused|cannot/i.test(connectResult);
    if (failed) {
      return reply(
        `❌ 무선 ADB 연결 실패
` +
        `오류: ${connectResult}

` +
        `*확인사항*
` +
        `• 개발자 옵션 → 무선 디버깅이 켜져 있는지
` +
        `• 같은 Wi-Fi 네트워크에 있는지
` +
        `• Android 10 이하라면 먼저 USB 연결 후 \`adb tcpip 5555\` 실행 필요`
      );
    }

    // 연결된 디바이스 목록 조회
    const devices = getConnectedDevices();
    const deviceList = devices.length > 0
      ? devices.map((_, i) => `• 디바이스 ${i + 1}`).join('\n')
      : '• 없음';

    await reply(
      `✅ 무선 ADB 연결 완료!\n` +
      `*현재 연결된 디바이스 (${devices.length}대)*\n` +
      deviceList
    );

  } catch (err) {
    await reply(
      `❌ 무선 ADB 연결 실패\n` +
      `오류: ${err.message}`
    );
  }
});




// ============================================================
// 검색바 TC 자동화 함수
// 플로우: 앱 재실행 → 홈 검색바 → 야탑동 검색 → 야탑동 선택
//         → 유연한 일정 탭 → 일주일 선택 → 다음 → 검색 → 결과 확인
// ============================================================
async function adbSearchFlow(packageName, deviceId, mode = 'flexible') {
  const adb    = FIREBASE_CONFIG.ADB_PATH;
  const prefix = deviceId ? `-s ${deviceId}` : '';

  const debugTs  = Date.now();
  const debugShots = process.env.DEBUG_SCREENSHOTS === 'true';
  const debugDir = debugShots ? `${os.homedir()}/Desktop/search_debug_${debugTs}` : null;
  if (debugDir) fs.mkdirSync(debugDir, { recursive: true });

  const screenshot = (stepName) => {
    if (!debugShots) return Promise.resolve();
    return new Promise((resolve) => {
      const src  = `/sdcard/debug_search_${stepName}.png`;
      const dest = `${debugDir}/${stepName}.png`;
      exec(`${adb} ${prefix} shell screencap -p ${src} && ${adb} ${prefix} pull ${src} ${dest}`,
        (err) => { console.log(err ? `[디버그] 실패(${stepName})` : `[디버그] ${dest}`); resolve(); }
      );
    });
  };

  const tap = (x, y, desc) => new Promise((resolve, reject) => {
    console.log(`[검색바] tap (${x}, ${y}) - ${desc}`);
    exec(`${adb} ${prefix} shell input tap ${x} ${y}`, (err) =>
      err ? reject(new Error(`tap 실패 (${desc}): ${err.message}`)) : resolve()
    );
  });

  // 한글 포함 텍스트 입력: ADBKeyboard 방식
  const type = async (text, desc) => {
    console.log(`[검색바] input text (ADBKeyboard) - ${desc}: "${text}"`);
    await new Promise((resolve, reject) => {
      exec(
        `${adb} ${prefix} shell am broadcast -a ADB_INPUT_TEXT --es msg '${text.replace(/'/g, "\'")}'`,
        (err, stdout, stderr) => {
          console.log(`[검색바] ADBKeyboard 결과: stdout=${stdout?.trim()} stderr=${stderr?.trim()}`);
          if (err) reject(new Error(`ADBKeyboard 입력 실패: ${err.message}\nstderr: ${stderr}`));
          else resolve();
        }
      );
    });
    await wait(500);
  };

  const keyevent = (code) => new Promise((resolve) => {
    exec(`${adb} ${prefix} shell input keyevent ${code}`, () => resolve());
  });

  // ── 화면 해상도 조회
  const screenSize = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
      const m = stdout?.match(/(\d+)x(\d+)/);
      resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
    });
  });
  console.log(`[검색바] 화면 해상도: ${screenSize.w}x${screenSize.h}`);

  // ── Step 0. 화면 깨우기 + 잠금 해제
  await wakeUpDevice(deviceId);
  await wait(500);

  // ── Step 1. 앱 재실행 (로그인 상태 유지)
  console.log('[검색바] Step 1: 앱 재실행');
  await adbForceStop(packageName, deviceId).catch(() => {});
  await wait(1000);
  await new Promise((resolve, reject) => {
    exec(
      `${adb} ${prefix} shell monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`,
      (err, stdout, stderr) => {
        const out = stdout + stderr;
        (err || out.includes('error') || out.includes('Exception'))
          ? reject(new Error(`앱 실행 실패: ${out}`)) : resolve();
      }
    );
  });
  await wait(3000);
  await screenshot('01_home');

  // ── Step 2. 홈화면 상단 검색바 tap (UI dump)
  console.log('[검색바] Step 2: 홈 검색바 tap');
  const dump1 = await getUiDump(adb, prefix);
  const searchBar = parseBoundsCenter(dump1,
    /(<node[^>]*text="동네 · 주변 장소로 검색"[^>]*>)/,
    /(<node[^>]*content-desc="동네 · 주변 장소로 검색"[^>]*>)/
  );
  if (!searchBar) throw new Error('홈 검색바를 찾을 수 없어요');
  await tap(searchBar.x, searchBar.y, '홈 검색바');
  await wait(1500);
  await screenshot('02_search_detail');

  // ── Step 3. 검색창 tap → 야탑동 입력
  console.log('[검색바] Step 3: 검색창 tap → 야탑동 입력');
  // 검색 입력창 tap (검색 상세화면 상단 검색바)
  const dump2a = await getUiDump(adb, prefix);
  const searchInput = parseBoundsCenter(dump2a,
    /(<node[^>]*text="동네 · 주변 장소로 검색"[^>]*class="android\.widget\.EditText"[^>]*>)/,
    /(<node[^>]*class="android\.widget\.EditText"[^>]*>)/
  );
  if (searchInput) {
    await tap(searchInput.x, searchInput.y, '검색 입력창');
    await wait(800);
  }
  await type('야탑동', '검색어');
  await wait(2500); // 자동완성 결과 로딩 대기
  await screenshot('03_after_type');

  // ── Step 4. 야탑동 검색 결과 선택 (UI dump)
  console.log('[검색바] Step 4: 야탑동 검색 결과 선택');
  const dump2 = await getUiDump(adb, prefix);
  console.log('[검색바] dump2 야탑동 포함 여부:', dump2.includes('야탑동'));
  // 야탑동 주변 컨텍스트 출력
  const yatapIdx = dump2.indexOf('야탑동');
  console.log('[검색바] 야탑동 주변 XML:', dump2.substring(Math.max(0, yatapIdx - 50), yatapIdx + 400));
  // 자동완성 결과 항목 탐색 (검색창 EditText 제외, 경기도 성남시 분당구 야탑동)
  const yatapResult = parseBoundsCenter(dump2,
    /(<node[^>]*text="경기도 성남시 분당구 야탑동"[^>]*>)/,
    /(<node[^>]*content-desc="[^"]*경기도 성남시 분당구 야탑동[^"]*"[^>]*>)/,
    /(<node[^>]*text="야탑동"[^>]*class="android\.widget\.TextView"[^>]*>)/
  );
  if (!yatapResult) throw new Error('야탑동 검색 결과를 찾을 수 없어요');
  await tap(yatapResult.x, yatapResult.y, '야탑동 선택');
  await wait(5000); // 달력 화면 진입 대기
  await screenshot('04_after_yatap');

  // ── Step 5~6. 일정 타입에 따라 분기
  const dump3 = await getUiDump(adb, prefix);

  if (mode === 'flexible') {
    // ── Step 5. 유연한 일정 탭 선택
    console.log('[검색바] Step 5: 유연한 일정 탭 선택');
    const flexTab = parseBoundsCenter(dump3,
      /(<node[^>]*text="유연한 일정"[^>]*>)/,
      /(<node[^>]*content-desc="유연한 일정[^"]*"[^>]*>)/
    );
    if (!flexTab) throw new Error('유연한 일정 탭을 찾을 수 없어요');
    await tap(flexTab.x, flexTab.y, '유연한 일정');
    await wait(2000);
    await screenshot('05_flexible_tab');

    // ── Step 6. 일주일 선택
    console.log('[검색바] Step 6: 일주일 선택');
    const dump4 = await getUiDump(adb, prefix);
    const weekBtn = parseBoundsCenter(dump4,
      /(<node[^>]*text="일주일"[^>]*>)/,
      /(<node[^>]*content-desc="일주일[^"]*"[^>]*>)/
    );
    if (!weekBtn) throw new Error('일주일 버튼을 찾을 수 없어요');
    await tap(weekBtn.x, weekBtn.y, '일주일');
    await wait(1500);
    await screenshot('06_week_selected');

  } else if (mode === 'exact') {
    // ── Step 5. 정확한 일정 탭 선택 (기본값이므로 이미 선택돼 있을 수 있음)
    console.log('[검색바] Step 5: 정확한 일정 탭 확인');
    const exactTab = parseBoundsCenter(dump3,
      /(<node[^>]*text="정확한 일정"[^>]*>)/,
      /(<node[^>]*content-desc="정확한 일정[^"]*"[^>]*>)/
    );
    if (exactTab) {
      await tap(exactTab.x, exactTab.y, '정확한 일정');
      await wait(1500);
    }
    await screenshot('05_exact_tab');

    // ── Step 6. 4월 1일 선택
    console.log('[검색바] Step 6: 4월 1일 선택');
    const dump4 = await getUiDump(adb, prefix);
    const apr1 = parseBoundsCenter(dump4,
      /(<node[^>]*text="1"[^>]*content-desc="[^"]*4월 1일[^"]*"[^>]*>)/,
      /(<node[^>]*content-desc="[^"]*4월 1일[^"]*"[^>]*>)/,
      /(<node[^>]*content-desc="1, 수요일, 4월 2026[^"]*"[^>]*>)/
    );
    if (!apr1) throw new Error('4월 1일을 찾을 수 없어요 (UI dump) - 달력을 스크롤 해야 할 수도 있어요');
    await tap(apr1.x, apr1.y, '4월 1일');
    await wait(1000);
    await screenshot('06_apr1_selected');

    // ── Step 7. 4월 7일 선택
    console.log('[검색바] Step 7: 4월 7일 선택');
    const dump5b = await getUiDump(adb, prefix);
    const apr7 = parseBoundsCenter(dump5b,
      /(<node[^>]*content-desc="[^"]*4월 7일[^"]*"[^>]*>)/,
      /(<node[^>]*content-desc="7, 화요일, 4월 2026[^"]*"[^>]*>)/
    );
    if (!apr7) throw new Error('4월 7일을 찾을 수 없어요 (UI dump)');
    await tap(apr7.x, apr7.y, '4월 7일');
    await wait(1000);
    await screenshot('06_apr7_selected');
  }

  // ── Step 7. 다음→ 버튼 tap
  console.log('[검색바] Step 7: 다음→ 버튼 tap');
  const dump5 = await getUiDump(adb, prefix);
  const nextIdx = dump5.indexOf('다음');
  console.log('[검색바] 다음 주변 XML:', dump5.substring(Math.max(0, nextIdx - 50), nextIdx + 300));
  const nextBtn = parseBoundsCenter(dump5,
    /(<node[^>]*text="다음 →"[^>]*>)/,
    /(<node[^>]*text="다음→"[^>]*>)/,
    /(<node[^>]*content-desc="다음 →"[^>]*>)/,
    /(<node[^>]*content-desc="다음→"[^>]*>)/,
    /(<node[^>]*text="다음[^"]*"[^>]*>)/
  );
  // Flutter 버튼은 text가 없을 수 있어서 좌표 직접 탭 (우하단 고정 위치)
  const nextX = nextBtn ? nextBtn.x : Math.floor(screenSize.w * 0.79);
  const nextY = nextBtn ? nextBtn.y : Math.floor(screenSize.h * 0.905);
  console.log(`[검색바] 다음→ 버튼: (${nextX}, ${nextY}) ${nextBtn ? 'UI dump' : '좌표 fallback'}`);
  await tap(nextX, nextY, '다음→');
  await wait(2500);
  await screenshot('07_guest_screen');

  // ── Step 8. 검색 버튼 tap (인원 선택 없이)
  console.log('[검색바] Step 8: 검색 버튼 tap');
  const dump6 = await getUiDump(adb, prefix);
  const searchBtn = parseBoundsCenter(dump6,
    /(<node[^>]*text="검색"[^>]*class="android\.widget\.Button"[^>]*>)/,
    /(<node[^>]*class="android\.widget\.Button"[^>]*text="검색"[^>]*>)/,
    /(<node[^>]*content-desc="검색"[^>]*>)/,
    /(<node[^>]*text="검색"[^>]*>)/
  );
  const searchX = searchBtn ? searchBtn.x : Math.floor(screenSize.w * 0.5);
  const searchY = searchBtn ? searchBtn.y : Math.floor(screenSize.h * 0.905);
  console.log(`[검색바] 검색 버튼: (${searchX}, ${searchY}) ${searchBtn ? 'UI dump' : '좌표 fallback'}`);
  await tap(searchX, searchY, '검색');
  await wait(6000); // 검색 결과 로딩 대기
  await screenshot('08_search_result');

  // ── Step 9. 검색 결과 확인 (야탑동 텍스트 + N개의 집)
  console.log('[검색바] Step 9: 검색 결과 확인');
  const dump7 = await getUiDump(adb, prefix);
  const hasYatap   = /야탑동/.test(dump7);
  const housesMatch = dump7.match(/(\d+)개의 집/);
  const houseCount  = housesMatch ? housesMatch[1] : null;

  if (!hasYatap) throw new Error('검색 결과에 야탑동이 표시되지 않아요');
  if (!houseCount) throw new Error('검색 결과 매물 수를 확인할 수 없어요');

  console.log(`[검색바] ✅ 검색 결과 확인 완료 - 야탑동 ${houseCount}개의 집`);
  return { success: true, houseCount, debugDir };
}

// ============================================================
// 메시지 감지: "!검색바"
// ============================================================
app.message(/^!검색 유연한일정$/, async ({ message, say }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const envKey      = 'android-staging';
  const packageName = ANDROID_PACKAGES[envKey];

  const devices = getConnectedDevices();
  if (devices.length === 0) {
    return say({ text: '❌ 연결된 Android 디바이스가 없어요.', thread_ts: message.ts });
  }

  if (!acquireLock()) {
    return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });
  }

  // TODO: 테스트 완료 후 슬랙 알림 주석 해제
  // const loadingMsg = await say({ text: `🔍 검색바 TC 진행 중... (\`${envKey}\`)`, thread_ts: message.ts });
  // const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });
  const reply = (text) => Promise.resolve(console.log('[검색바TC 슬랙 비활성]', text));

  const startTime = Date.now();

  try {
    const result  = await adbSearchFlow(packageName, devices[0]);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    console.log(`[검색바TC] ✅ 완료! 야탑동 ${result.houseCount}개의 집 | ${elapsed}초`);
    await adbForceStop(packageName, devices[0]).catch(() => {});

  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error('[검색바TC 오류]', err.stack || err.message);
    console.log(`[검색바TC] ❌ 실패! ${err.message} | ${elapsed}초`);
    await adbForceStop(packageName, devices[0]).catch(() => {});
  } finally {
    releaseLock();
  }
});

// ============================================================
// 메시지 감지: "!검색 정확한일정"
// ============================================================
app.message(/^!검색 정확한일정$/, async ({ message, say }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const envKey      = 'android-staging';
  const packageName = ANDROID_PACKAGES[envKey];

  const devices = getConnectedDevices();
  if (devices.length === 0) {
    return say({ text: '❌ 연결된 Android 디바이스가 없어요.', thread_ts: message.ts });
  }

  if (!acquireLock()) {
    return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });
  }

  // TODO: 테스트 완료 후 슬랙 알림 주석 해제
  const reply = (text) => Promise.resolve(console.log('[검색TC 정확한일정 슬랙 비활성]', text));

  const startTime = Date.now();

  try {
    const result  = await adbSearchFlow(packageName, devices[0], 'exact');
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[검색TC 정확한일정] ✅ 완료! 야탑동 ${result.houseCount}개의 집 | ${elapsed}초`);
    await adbForceStop(packageName, devices[0]).catch(() => {});
  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error('[검색TC 정확한일정 오류]', err.stack || err.message);
    console.log(`[검색TC 정확한일정] ❌ 실패! ${err.message} | ${elapsed}초`);
    await adbForceStop(packageName, devices[0]).catch(() => {});
  } finally {
    releaseLock();
  }
});


// ============================================================
// 예약 요청 TC 자동화 함수
// 플로우: 딥링크 숙소 진입 → 계약 조건 확인 → 스크롤 → 약관 동의 → 계약 요청
// ============================================================
async function adbBookingRequestFlow(deviceId, accommodationId = '30033', envKey = 'android-staging', nights = null, adultCount = 1, childCount = 0, infantCount = 0, paymentMethod = 'direct') {
  const adb    = FIREBASE_CONFIG.ADB_PATH;
  const prefix = deviceId ? `-s ${deviceId}` : '';
  const packageName = ANDROID_PACKAGES[envKey] || ANDROID_PACKAGES['android-staging'];

  const debugTs  = Date.now();
  const debugShots = process.env.DEBUG_SCREENSHOTS === 'true';
  const debugDir = debugShots ? `${os.homedir()}/Desktop/booking_debug_${debugTs}` : null;
  if (debugDir) fs.mkdirSync(debugDir, { recursive: true });

  const screenshot = (stepName) => {
    if (!debugShots) return Promise.resolve();
    return new Promise((resolve) => {
      const src  = `/sdcard/debug_booking_${stepName}.png`;
      const dest = `${debugDir}/${stepName}.png`;
      exec(`${adb} ${prefix} shell screencap -p ${src} && ${adb} ${prefix} pull ${src} ${dest}`,
        (err) => { console.log(err ? `[계약요청] 스크린샷 실패(${stepName})` : `[계약요청] ${dest}`); resolve(); }
      );
    });
  };

  const tap = (x, y, desc) => new Promise((resolve, reject) => {
    console.log(`[계약요청] tap (${x}, ${y}) - ${desc}`);
    exec(`${adb} ${prefix} shell input tap ${x} ${y}`, (err) =>
      err ? reject(new Error(`tap 실패 (${desc}): ${err.message}`)) : resolve()
    );
  });

  const swipe = (x1, y1, x2, y2, duration = 500) => new Promise((resolve) => {
    exec(`${adb} ${prefix} shell input swipe ${x1} ${y1} ${x2} ${y2} ${duration}`, () => resolve());
  });

  // 화면 해상도 조회
  const screenSize = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
      const m = stdout?.match(/(\d+)x(\d+)/);
      resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
    });
  });
  const cx = Math.floor(screenSize.w / 2);

  // ── Step 0. 화면 깨우기 + 앱 강제 종료 후 딥링크 준비
  await wakeUpDevice(deviceId);
  await wait(500);
  await adbForceStop(packageName, deviceId).catch(() => {});
  await wait(800);

  // ── Step 1. 딥링크로 숙소 진입
  console.log('[계약요청] Step 1: 딥링크 숙소 진입');
  await new Promise((resolve, reject) => {
    exec(
      (() => {
        let deepLink = `live1month://accommodations/${accommodationId}`;
        if (nights) {
          const checkIn = new Date();
          checkIn.setDate(checkIn.getDate() + 7);
          const checkOut = new Date(checkIn);
          checkOut.setDate(checkOut.getDate() + nights);
          const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
          const guestsCount = adultCount + childCount + infantCount;
          deepLink += `??view-category-id=1&specific-check-in-date=${fmt(checkIn)}&specific-check-out-date=${fmt(checkOut)}&adult-count=${adultCount}&child-count=${childCount}&infant-count=${infantCount}&pet-count=0&guests-count=${guestsCount}`;
          console.log(`[계약요청] 딥링크 날짜: ${fmt(checkIn)} ~ ${fmt(checkOut)} (${nights}박)`);
        }
        return `${adb} ${prefix} shell "am start -n ${packageName}/com.live1month.live1month.MainActivity -a android.intent.action.VIEW -d '${deepLink}'"`;
      })(),
      (err, stdout, stderr) => {
        console.log(`[계약요청] 딥링크 결과: ${stdout?.trim()} ${stderr?.trim()}`);
        err ? reject(new Error(`딥링크 실패: ${err.message}`)) : resolve();
      }
    );
  });
  await wait(4000);
  await screenshot('01_accommodation');

  // ── Step 2. 계약 조건 확인 버튼 tap
  console.log('[계약요청] Step 2: 계약 조건 확인 버튼 tap');
  const dump1 = await getUiDump(adb, prefix);
  const contractBtn = parseBoundsCenter(dump1,
    /(<node[^>]*text="계약 조건 확인"[^>]*>)/,
    /(<node[^>]*content-desc="계약 조건 확인[^"]*"[^>]*>)/
  );
  const contractX = contractBtn ? contractBtn.x : Math.floor(screenSize.w * 0.5);
  const contractY = contractBtn ? contractBtn.y : Math.floor(screenSize.h * 0.905);
  console.log(`[계약요청] 계약 조건 확인 버튼: (${contractX}, ${contractY}) ${contractBtn ? 'UI dump' : '좌표 fallback'}`);
  await tap(contractX, contractY, '계약 조건 확인');
  await wait(2000);
  await screenshot('02_contract');

  // ── Step 3. 최하단 스크롤
  console.log('[계약요청] Step 3: 최하단 스크롤');
  for (let i = 0; i < 5; i++) {
    await swipe(cx, Math.floor(screenSize.h * 0.7), cx, Math.floor(screenSize.h * 0.2), 400);
    await wait(500);
  }
  await screenshot('03_scrolled');

  // ── Step 3-1. 결제 수단 선택 (자동결제일 때만)
  if (paymentMethod === 'auto') {
    console.log('[계약요청] Step 3-1: 호스트 수락 즉시 자동 결제 선택');
    const dumpAuto = await getUiDump(adb, prefix);
    const autoPayBtn = parseBoundsCenter(dumpAuto,
      /(<node[^>]*text="호스트 수락 즉시 자동 결제"[^>]*>)/,
      /(<node[^>]*content-desc="호스트 수락 즉시 자동 결제[^"]*"[^>]*>)/
    );
    if (!autoPayBtn) throw new Error('호스트 수락 즉시 자동 결제 버튼을 찾을 수 없어요');
    await tap(autoPayBtn.x, autoPayBtn.y, '호스트 수락 즉시 자동 결제');
    await wait(1000);
    await screenshot('03b_auto_payment_selected');

    // 자동결제 선택 후 하단 스크롤 → 필수 약관 전체 동의 노출
    for (let i = 0; i < 3; i++) {
      await swipe(cx, Math.floor(screenSize.h * 0.7), cx, Math.floor(screenSize.h * 0.2), 400);
      await wait(500);
    }
    await screenshot('03c_scrolled_after_auto');
  }

  // ── Step 4. 필수 약관 전체 동의 버튼 tap
  console.log('[계약요청] Step 4: 필수 약관 전체 동의 tap');
  const dump2 = await getUiDump(adb, prefix);
  const agreeBtn = parseBoundsCenter(dump2,
    /(<node[^>]*text="필수 약관 전체 동의"[^>]*>)/,
    /(<node[^>]*content-desc="필수 약관 전체 동의[^"]*"[^>]*>)/
  );
  const agreeX = agreeBtn ? agreeBtn.x : Math.floor(screenSize.w * 0.5);
  const agreeY = agreeBtn ? agreeBtn.y : Math.floor(screenSize.h * 0.75);
  console.log(`[계약요청] 필수 약관 전체 동의: (${agreeX}, ${agreeY}) ${agreeBtn ? 'UI dump' : '좌표 fallback'}`);
  await tap(agreeX, agreeY, '필수 약관 전체 동의');
  await wait(1500);
  await screenshot('04_agreed');

  // ── Step 4-1. 가격 검증 (금액확인과 동일 로직)
  console.log('[계약요청] Step 4-1: 가격 검증 API 호출');
  let priceVerifyMsg = '';
  try {
    const fmt2 = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const ci2 = new Date(); ci2.setDate(ci2.getDate() + 7);
    const co2 = new Date(ci2); co2.setDate(co2.getDate() + nights);

    // 숙소 등록값 조회
    const accRes2  = await fetch(`https://dev-1-api-gateway.liveanywhere.me/v2/accommodations/${accommodationId}`);
    if (!accRes2.ok) throw new Error(`숙소 조회 실패: ${accRes2.status}`);
    const accBody2 = (await accRes2.json()).body;

    const sections2    = accBody2.price_sections || [];
    const daySection2  = sections2.find(s => nights >= s.start_day && (s.end_day === 0 || nights <= s.end_day)) || sections2[sections2.length - 1];
    const dayPrice2    = daySection2?.day_price?.amount || accBody2.default_price?.amount || 0;
    const basePax2     = accBody2.guests_count ?? 1;
    const extraCharge2 = accBody2.has_guest_extra_charge ? (accBody2.guest_extra_charge?.amount || 0) : 0;
    const utilFee2     = accBody2.utility_fee_information?.utility_fee_include ? 0 : (accBody2.utility_fee_information?.utility_fee?.amount || 0);
    const cleanFee2    = accBody2.cleaning_fee_information?.cleaning_fee_include ? 0 : (accBody2.cleaning_fee_information?.cleaning_fee?.amount || 0);
    const depSection2  = (accBody2.security_deposit_sections || []).find(s => nights >= s.start_day && (s.end_day === 0 || nights <= s.end_day));
    const deposit2     = depSection2?.security_deposit_include ? 0 : (depSection2?.security_deposit || 0);
    const gRate2       = accBody2.guest_service_fee_rate || 0;
    const hRate2       = accBody2.host_service_fee_rate  || 0;
    const discountRates2 = accBody2.period_discount_rates || [];
    const periodPrices2  = accBody2.period_prices || [];
    const isBusinessShortTerm2 = accBody2.business_type === 'BUSINESS' && accBody2.allows_short_term_rental === true;
    const isShortTerm2 = accBody2.allows_short_term_rental === true;

    // API 계산 (FINAL / NORMAL / SUPPLY)
    const apiResults2 = {};
    for (const opt of ['FINAL', 'NORMAL', 'SUPPLY']) {
      const res = await fetch(`https://dev-1-api-gateway.liveanywhere.me/v1/accommodations/${accommodationId}/prices/calculate/range`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ start_date: fmt2(ci2), end_date: fmt2(co2),
          currency: 'KRW', adult_count: adultCount, child_count: childCount,
          infant_count: infantCount, pet_count: petCount, price_option: opt }),
      });
      apiResults2[opt] = (await res.json()).body?.priceSummary || null;
    }
    const psF2 = apiResults2['FINAL'], psN2 = apiResults2['NORMAL'], psS2 = apiResults2['SUPPLY'];

    const apiSupply2   = psN2?.supply_price?.amount || 0;
    const apiUtil2     = psN2?.utility_fee_information?.utility_fee?.amount || 0;
    const apiClean2    = psN2?.cleaning_fee_information?.total_cleaning_fee?.amount || 0;
    const apiSvcRent2  = psN2?.guest_service_fee_detail?.accommodation_service_fee?.amount || 0;
    const apiSvcOther2 = psN2?.guest_service_fee_detail?.additional_service_fee?.amount || 0;
    const apiSvcTot2   = psN2?.guest_service_fee_detail?.total_guest_service_fee?.amount || 0;
    const apiDeposit2  = psN2?.security_deposit?.amount || 0;
    const apiFinalF2   = psF2?.final_price?.amount || 0;
    const apiFinalN2   = psN2?.final_price?.amount || 0;
    const apiFinalS2   = psS2?.final_price?.amount || 0;
    const apiTotalF2   = psF2?.total_price?.amount || 0;
    const apiTotalN2   = psN2?.total_price?.amount || 0;
    const apiTotalS2   = psS2?.total_price?.amount || 0;

    // 기타 수수료율 역산
    const totalOther2 = utilFee2 * nights + cleanFee2;
    const gORate2 = totalOther2 > 0 ? apiSvcOther2 / totalOther2 : gRate2;

    // 계산기 계산
    const petCleanFee2 = accBody2.cleaning_fee_information?.pet_cleaning_fee?.amount || 0;
    const calc2 = calcCore({ nights, adultCount, childCount,
      dayPrice: dayPrice2, basePax: basePax2, extraCharge: extraCharge2,
      utilFee: utilFee2, cleanFee: cleanFee2, deposit: deposit2, gRate: gRate2, hRate: hRate2,
      gORate: gORate2, checkIn: ci2, periodDiscountRates: discountRates2, periodPrices: periodPrices2,
      isBusinessShortTerm: isBusinessShortTerm2, isShortTerm: isShortTerm2,
      petCleanFee: petCleanFee2, petCount: 0 });

    // 현재 priceOption은 FINAL 기준
    const apiOptFinal2 = apiFinalF2;
    const apiOptTotal2 = apiTotalF2;
    const calcDisplayFinal2 = calc2.guestNodep;
    const calcDisplayTotal2 = calc2.guestTotal;

    // 비교
    const ck2 = (a, b) => (a !== null && b !== null && Math.abs(a - b) <= 100) ? '✅' : (a === null ? '➖' : '❌');
    const rentOk2   = ck2(apiSupply2,  calc2.totalRent);
    const utilOk2   = ck2(apiUtil2,    calc2.totalUtil);
    const cleanOk2  = ck2(apiClean2,   calc2.totalClean);
    const svcOk2    = ck2(apiSvcTot2,  calc2.svcTotal);
    const depositOk2 = ck2(apiDeposit2, deposit2);
    const finalOk2  = ck2(apiOptFinal2, calcDisplayFinal2);
    const totalOk2  = ck2(apiOptTotal2, calcDisplayTotal2);
    const allOk2    = [rentOk2, utilOk2, cleanOk2, svcOk2, depositOk2, finalOk2, totalOk2].every(s => s === '✅');

    const gRatePct2 = Math.round(gRate2 * 1000) / 10;
    const hRatePct2 = Math.round(hRate2 * 1000) / 10;

    let msg2 = `${allOk2 ? '✅' : '❌'} *가격 검증 ${allOk2 ? '완료' : '불일치'} — ${nights}박 / 숙소 ID ${accommodationId}*\n`;
    msg2 += `━━━━━━━━━━━━━━━━━━━\n`;
    msg2 += `🏠 *숙소 등록값*\n`;
    msg2 += `• 박당 임대료: ${won(dayPrice2)}  공과금/박: ${won(utilFee2)}  청소비: ${won(cleanFee2)}\n`;
    msg2 += `• 보증금: ${won(deposit2)}  추가인원비: ${extraCharge2 > 0 ? won(extraCharge2) : '없음'}  기준인원: ${basePax2}인\n`;
    msg2 += `• 수수료율: 게스트 ${gRatePct2}% / 호스트 ${hRatePct2}%\n`;
    discountRates2.forEach(d => {
      const sd = d.start_date, ed = d.end_date;
      msg2 += `• 기간할인: ${sd.year}.${String(sd.month).padStart(2,'0')}.${String(sd.date).padStart(2,'0')} ~ ${ed.year}.${String(ed.month).padStart(2,'0')}.${String(ed.date).padStart(2,'0')} (${Math.round(d.discount_rate * 100)}%)\n`;
    });
    periodPrices2.forEach((p, i) => {
      const sd = p.start_date, ed = p.end_date;
      msg2 += `• 성수기 ${i+1}: ${sd.year}.${String(sd.month).padStart(2,'0')}.${String(sd.date).padStart(2,'0')} ~ ${ed.year}.${String(ed.month).padStart(2,'0')}.${String(ed.date).padStart(2,'0')} / ${won(p.price.amount)}\n`;
    });
    msg2 += `━━━━━━━━━━━━━━━━━━━\n`;
    msg2 += `📡 *API 계산값 (FINAL)*\n`;
    msg2 += `• 임대료: ${won(apiSupply2)}  ${rentOk2}\n`;
    msg2 += `• 공과금: ${won(apiUtil2)}  ${utilOk2}\n`;
    msg2 += `• 청소비: ${won(apiClean2)}  ${cleanOk2}\n`;
    msg2 += `• 서비스수수료: ${won(apiSvcTot2)}  ${svcOk2}\n`;
    msg2 += `• 보증금: ${won(apiDeposit2)}  ${depositOk2}\n`;
    msg2 += `• 실이용금액: ${won(apiOptFinal2)}  ${finalOk2}\n`;
    msg2 += `• 총결제: ${won(apiOptTotal2)}  ${totalOk2}`;
    priceVerifyMsg = msg2;
    console.log(`[계약요청] 가격 검증 ${allOk2 ? '통과' : '불일치 (계속 진행)'}`);
  } catch (e) {
    console.log('[계약요청] 가격 검증 실패 (스킵):', e.message);
  }

  // ── Step 5. 계약 요청하기 버튼 tap (하단 고정 버튼)
  console.log('[계약요청] Step 5: 계약 요청하기 버튼 tap');
  const dump3 = await getUiDump(adb, prefix);
  const requestBtn = parseBoundsCenter(dump3,
    /(<node[^>]*text="계약 요청하기"[^>]*>)/,
    /(<node[^>]*content-desc="계약 요청하기[^"]*"[^>]*>)/
  );
  // Flutter 하단 버튼은 항상 좌표 fallback 사용 (UI dump 오탐 방지)
  const reqX = Math.floor(screenSize.w * 0.5);
  const reqY = Math.floor(screenSize.h * 0.905);
  console.log(`[계약요청] 계약 요청하기 버튼: (${reqX}, ${reqY}) ${requestBtn ? 'UI dump' : '좌표 fallback'}`);
  await tap(reqX, reqY, '계약 요청하기');
  await wait(3000);
  await screenshot('05_confirm_popup');

  // ── Step 6. 계약 기간 확인 팝업 → 요청 계속하기 tap (팝업 없으면 스킵)
  console.log('[계약요청] Step 6: 요청 계속하기 tap (팝업 있을 때만)');
  const dump4 = await getUiDump(adb, prefix);
  const continueBtn = parseBoundsCenter(dump4,
    /(<node[^>]*text="요청 계속하기"[^>]*>)/,
    /(<node[^>]*content-desc="요청 계속하기[^"]*"[^>]*>)/
  );
  if (continueBtn) {
    console.log(`[계약요청] 계약 기간 확인 팝업 감지 → 요청 계속하기 tap`);
    await tap(continueBtn.x, continueBtn.y, '요청 계속하기');
  } else {
    console.log('[계약요청] 계약 기간 확인 팝업 없음 (스킵)');
  }
  await wait(6000); // 계약 요청 처리 대기
  await screenshot('06_complete');

  // ── Step 7. 계약 확인 버튼 tap (하단 우측 고정 버튼, 좌표 fallback)
  console.log('[계약요청] Step 7: 계약 확인 버튼 tap');
  const dump5 = await getUiDump(adb, prefix);
  const confirmBtn = parseBoundsCenter(dump5,
    /(<node[^>]*text="계약 확인"[^>]*>)/,
    /(<node[^>]*content-desc="계약 확인[^"]*"[^>]*>)/
  );
  const confirmX = confirmBtn ? confirmBtn.x : Math.floor(screenSize.w * 0.65);
  const confirmY = confirmBtn ? confirmBtn.y : Math.floor(screenSize.h * 0.905);
  console.log(`[계약요청] 계약 확인 버튼: (${confirmX}, ${confirmY}) ${confirmBtn ? 'UI dump' : '좌표 fallback'}`);
  await tap(confirmX, confirmY, '계약 확인');
  await wait(2000);
  await screenshot('07_contract_detail');

  // ── Step 7-1. 계약번호 파싱
  const dump7 = await getUiDump(adb, prefix);
  const contractNoMatch = dump7.match(/계약번호[:\s]*(\d+)/);
  const contractNo = contractNoMatch ? contractNoMatch[1] : null;
  console.log(`[계약요청] 계약번호: ${contractNo || '파싱 실패'}`);

  // ── Step 8. X 버튼 tap → 홈화면 이동
  console.log('[계약요청] Step 8: X 버튼 tap → 홈화면');
  const dump6 = await getUiDump(adb, prefix);
  const closeBtn = parseBoundsCenter(dump6,
    /(<node[^>]*content-desc="뒤로"[^>]*>)/,
    /(<node[^>]*content-desc="닫기"[^>]*>)/
  );
  const closeX = closeBtn ? closeBtn.x : Math.floor(screenSize.w * 0.05);
  const closeY = closeBtn ? closeBtn.y : Math.floor(screenSize.h * 0.08);
  console.log(`[계약요청] X 버튼: (${closeX}, ${closeY}) ${closeBtn ? 'UI dump' : '좌표 fallback'}`);
  await tap(closeX, closeY, 'X 버튼');
  await wait(1500);
  await screenshot('08_home');

  console.log('[계약요청] ✅ 예약 요청 완료!');
  return { success: true, debugDir, contractNo, priceVerifyMsg };
}

// ============================================================
// 메시지 감지: "!계약요청"
// ============================================================
app.message(/^!(stg|dev|prod)\s+(?:(\d+)박\s+)?(?:성인(\d+)\s+)?(?:어린이(\d+)\s+)?(?:유아(\d+)\s+)?(?:반려동물(\d+)\s+)?직접결제\s+계약요청\s+(\d+)$/, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const envAlias     = context.matches[1].toLowerCase();
  const nights       = context.matches[2] ? parseInt(context.matches[2]) : 6;
  const adultCount   = context.matches[3] ? parseInt(context.matches[3]) : 1;
  const childCount   = context.matches[4] ? parseInt(context.matches[4]) : 0;
  const infantCount  = context.matches[5] ? parseInt(context.matches[5]) : 0;
  const petCount     = context.matches[6] ? parseInt(context.matches[6]) : 0;
  const accommodationId = context.matches[7];
  const envConf = ENV_CONFIG[envAlias];
  if (!envConf) return say({ text: `❌ 지원하지 않는 환경이에요: ${envAlias}`, thread_ts: message.ts });

  const devices = getConnectedDevices();
  const guestDevice = process.env.ADB_GUEST_DEVICE
    ? devices.find(d => d === process.env.ADB_GUEST_DEVICE) || devices[0]
    : devices[0];

  if (!guestDevice) {
    return say({ text: '❌ 연결된 Android 디바이스가 없어요.', thread_ts: message.ts });
  }

  if (!acquireLock()) {
    return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });
  }

  const loadingMsg = await say({ text: `🔄 계약 요청 진행 중... (숙소 ID: ${accommodationId})`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });

  const startTime = Date.now();

  try {
    const result = await adbBookingRequestFlow(guestDevice, accommodationId, envConf.envKey, nights, adultCount, childCount, infantCount);

    // 가격 검증 메시지 슬랙 전송
    if (result.priceVerifyMsg) {
      await app.client.chat.postMessage({
        channel:   message.channel,
        thread_ts: loadingMsg.ts,
        text:      result.priceVerifyMsg,
        mrkdwn:    true,
      });
    }

    // 계약승인 자동 실행
    await reply(`✅ 계약 요청 완료! 계약승인 진행 중...\n🏠 숙소 ID: ${accommodationId}  |  📋 계약번호: ${result.contractNo}`);

    const devices2 = getConnectedDevices();
    const hostDevice = process.env.ADB_HOST_DEVICE
      ? devices2.find(d => d === process.env.ADB_HOST_DEVICE) || devices2[1] || devices2[0]
      : devices2[1] || devices2[0];

    const approvalResult = await adbHostApprovalFlow(hostDevice, result.contractNo, envConf.envKey);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    await reply(
      `✅ 계약 요청 + 계약 승인 완료!\n` +
      `🏠 숙소 ID: ${accommodationId}  |  📋 계약번호: ${result.contractNo}\n` +
      `⏱️ 소요시간: ${elapsed}초`
    );

    // 07_contract_detail 스크린샷 업로드
    const debugDir = result.debugDir;
    if (debugDir) {
      const filePath = `${debugDir}/07_contract_detail.png`;
      if (fs.existsSync(filePath)) {
        await app.client.files.uploadV2({
          channel_id: message.channel,
          thread_ts:  loadingMsg.ts,
          file:       fs.createReadStream(filePath),
          filename:   '07_contract_detail.png',
          title:      '📋 계약 요청 확인',
        }).catch(e => console.log('[슬랙 업로드 실패]', e.message));
      }
    }

  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error('[계약요청TC 오류]', err.stack || err.message);
    await reply(`❌ 예약 요청 TC 실패! (${elapsed}초)\n오류: ${err.message}`);
  } finally {
    releaseLock();
  }
});



// ============================================================
// 메시지 감지: "!stg/dev/prod [N박] 자동결제 계약요청 [숙소ID]"
// ============================================================
app.message(/^!(stg|dev|prod)\s+(?:(\d+)박\s+)?(?:성인(\d+)\s+)?(?:어린이(\d+)\s+)?(?:유아(\d+)\s+)?(?:반려동물(\d+)\s+)?자동결제\s+계약요청\s+(\d+)$/, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const envAlias        = context.matches[1].toLowerCase();
  const nights          = context.matches[2] ? parseInt(context.matches[2]) : 6;
  const adultCount      = context.matches[3] ? parseInt(context.matches[3]) : 1;
  const childCount      = context.matches[4] ? parseInt(context.matches[4]) : 0;
  const infantCount     = context.matches[5] ? parseInt(context.matches[5]) : 0;
  const petCount        = context.matches[6] ? parseInt(context.matches[6]) : 0;
  const accommodationId = context.matches[7];
  const envConf = ENV_CONFIG[envAlias];
  if (!envConf) return say({ text: `❌ 지원하지 않는 환경이에요: ${envAlias}`, thread_ts: message.ts });

  const devices = getConnectedDevices();
  const guestDevice = process.env.ADB_GUEST_DEVICE
    ? devices.find(d => d === process.env.ADB_GUEST_DEVICE) || devices[0]
    : devices[0];

  if (!guestDevice) return say({ text: '❌ 연결된 Android 디바이스가 없어요.', thread_ts: message.ts });
  if (!acquireLock()) return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });

  const loadingMsg = await say({ text: `🔄 자동결제 계약 요청 진행 중... (숙소 ID: ${accommodationId})`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });
  const startTime = Date.now();

  try {
    const result = await adbBookingRequestFlow(guestDevice, accommodationId, envConf.envKey, nights, adultCount, childCount, infantCount, 'auto');

    if (result.priceVerifyMsg) {
      await app.client.chat.postMessage({
        channel:   message.channel,
        thread_ts: loadingMsg.ts,
        text:      result.priceVerifyMsg,
        mrkdwn:    true,
      });
    }

    await reply(`✅ 자동결제 계약 요청 완료! 계약승인 진행 중...\n🏠 숙소 ID: ${accommodationId}  |  📋 계약번호: ${result.contractNo}`);

    const devices2 = getConnectedDevices();
    const hostDevice = process.env.ADB_HOST_DEVICE
      ? devices2.find(d => d === process.env.ADB_HOST_DEVICE) || devices2[1] || devices2[0]
      : devices2[1] || devices2[0];

    await adbHostApprovalFlow(hostDevice, result.contractNo, envConf.envKey);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    await reply(
      `✅ 자동결제 계약 요청 + 계약 승인 완료 + 결제 완료!\n` +
      `🏠 숙소 ID: ${accommodationId}  |  📋 계약번호: ${result.contractNo}\n` +
      `⏱️ 소요시간: ${elapsed}초`
    );

    const debugDir = result.debugDir;
    if (debugDir) {
      const filePath = `${debugDir}/07_contract_detail.png`;
      if (fs.existsSync(filePath)) {
        await app.client.files.uploadV2({
          channel_id: message.channel,
          thread_ts:  loadingMsg.ts,
          file:       fs.createReadStream(filePath),
          filename:   '07_contract_detail.png',
          title:      '📋 자동결제 계약 요청 확인',
        }).catch(e => console.log('[슬랙 업로드 실패]', e.message));
      }
    }

  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error('[자동결제계약요청TC 오류]', err.stack || err.message);
    await reply(`❌ 자동결제 계약 요청 TC 실패! (${elapsed}초)\n오류: ${err.message}`);
  } finally {
    releaseLock();
  }
});

// ============================================================
// 메시지 감지: "!이슈등록 [제목]"
// ============================================================
app.message(/^!이슈등록\s+(.+)/i, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const summary = context.matches[1].trim();
  const userId  = message.user;

  console.log(`[이슈등록] "${summary}" by ${userId}`);

  // 로딩 메시지 (스레드)
  const loadingMsg = await say({
    text: `🌙 이슈를 생성하는 중입니다.`,
    thread_ts: message.ts,
  });

  try {
    // Jira 이슈 생성
    const issue = await createJiraIssue(summary);
    console.log(`[이슈등록] 생성 완료: ${issue.key}`);

    // 이슈 카드로 업데이트
    await app.client.chat.update({
      channel: message.channel,
      ts:      loadingMsg.ts,
      text:    `✅ Jira 이슈가 생성됐어요: ${issue.key}`,
      blocks:  buildIssueCard(issue.key, summary),
    });

  } catch (err) {
    console.error('[이슈등록 오류]', err.message);
    await app.client.chat.update({
      channel: message.channel,
      ts:      loadingMsg.ts,
      text:    `❌ 이슈 생성 실패: ${err.message}`,
    });
  }
});

// ============================================================
// 버튼 액션: 나에게 할당
// ============================================================
app.action('assign_to_me', async ({ body, ack, client }) => {
  await ack();
  const issueKey  = body.actions[0].value;
  const userId    = body.user.id;
  const userName  = body.user.name;
  const channelId = body.container.channel_id;
  const threadTs  = body.message.ts; // 이슈 카드 메시지 ts = 스레드 부모

  await client.chat.postMessage({
    channel:   channelId,
    thread_ts: threadTs,
    text: `🔄 <@${userId}>님에게 이슈를 할당하는 중입니다.`,
  });

  try {
    const accountId = await getJiraAccountId(userId, client);
    if (accountId) {
      await assignJiraIssue(issueKey, accountId);
    }

    await client.chat.postMessage({
      channel:   channelId,
      thread_ts: threadTs,
      text: `🏃 *${userName}* 님이 본인에게 이슈를 할당했습니다.`,
    });
  } catch (err) {
    await client.chat.postMessage({
      channel:   channelId,
      thread_ts: threadTs,
      text: `❌ 할당 실패: ${err.message}`,
    });
  }
});

// ============================================================
// 버튼 액션: 팀원에게 할당 (드롭다운)
// ============================================================
app.action('assign_to_user', async ({ body, ack, client }) => {
  await ack();
  const issueKey     = body.message.blocks
    .find(b => b.elements?.find(e => e.action_id === 'assign_to_me'))
    ?.elements?.find(e => e.action_id === 'assign_to_me')?.value;
  const targetUserId = body.actions[0].selected_user;
  const actorName    = body.user.name;
  const channelId    = body.container.channel_id;
  const threadTs     = body.message.ts;

  const targetInfo = await client.users.info({ user: targetUserId });
  const targetName = targetInfo.user?.real_name || targetUserId;

  await client.chat.postMessage({
    channel:   channelId,
    thread_ts: threadTs,
    text: `🔄 *${targetName}* 님에게 이슈를 할당하는 중입니다.`,
  });

  try {
    const accountId = await getJiraAccountId(targetUserId, client);
    if (accountId && issueKey) {
      await assignJiraIssue(issueKey, accountId);
    }

    await client.chat.postMessage({
      channel:   channelId,
      thread_ts: threadTs,
      text: `🏃 *${actorName}* 님이 *${targetName}* 님에게 이슈를 할당했습니다.`,
    });
  } catch (err) {
    await client.chat.postMessage({
      channel:   channelId,
      thread_ts: threadTs,
      text: `❌ 할당 실패: ${err.message}`,
    });
  }
});

// ============================================================
// 버튼 액션: 처리완료
// ============================================================
app.action('close_issue', async ({ body, ack, client }) => {
  await ack();
  const issueKey  = body.actions[0].value;
  const userName  = body.user.name;
  const userId    = body.user.id;
  const channelId = body.container.channel_id;
  const threadTs  = body.message.ts;

  await client.chat.postMessage({
    channel:   channelId,
    thread_ts: threadTs,
    text: `🔄 <@${userId}>님이 이슈를 완료처리하는 중입니다.`,
  });

  try {
    await closeJiraIssue(issueKey);

    await client.chat.postMessage({
      channel:   channelId,
      thread_ts: threadTs,
      text: `🎉 *${userName}* 님이 이슈를 완료처리했습니다.`,
    });
  } catch (err) {
    await client.chat.postMessage({
      channel:   channelId,
      thread_ts: threadTs,
      text: `❌ 완료 처리 실패: ${err.message}`,
    });
  }
});

// ============================================================
// 버튼 액션: 제목 바꾸기 → 모달 팝업
// ============================================================
app.action('rename_issue', async ({ body, ack, client }) => {
  await ack();
  const issueKey = body.actions[0].value;

  // 현재 제목 추출 (블록에서 파싱)
  const sectionBlock = body.message.blocks?.find(b => b.type === 'section' && b.text?.text?.includes(issueKey));
  const currentSummary = sectionBlock?.text?.text
    ?.replace(/\*<[^>]+>\* /, '') // 링크 제거
    ?.trim() || '';

  // 모달 팝업
  await client.views.open({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'rename_issue_modal',
      private_metadata: JSON.stringify({
        issueKey,
        channelId: body.channel?.id || body.container?.channel_id,
        messageTs: body.message?.ts,
        threadTs:  body.message?.thread_ts || body.message?.ts,
      }),
      title: { type: 'plain_text', text: '제목 바꾸기' },
      submit: { type: 'plain_text', text: '저장' },
      close:  { type: 'plain_text', text: '취소' },
      blocks: [
        {
          type: 'input',
          block_id: 'new_summary_block',
          label: { type: 'plain_text', text: `${issueKey} 새 제목` },
          element: {
            type: 'plain_text_input',
            action_id: 'new_summary_input',
            initial_value: currentSummary,
            placeholder: { type: 'plain_text', text: '새 이슈 제목을 입력하세요' },
          },
        },
      ],
    },
  });
});

// ============================================================
// 모달 제출: 제목 저장
// ============================================================
app.view('rename_issue_modal', async ({ body, ack, client }) => {
  await ack();

  const meta       = JSON.parse(body.view.private_metadata);
  const { issueKey, channelId, messageTs, threadTs } = meta;
  const newSummary = body.view.state.values.new_summary_block.new_summary_input.value?.trim();
  const userName   = body.user.name;

  if (!newSummary) return;

  try {
    await updateJiraIssueSummary(issueKey, newSummary);

    // 원본 카드 메시지 업데이트
    await client.chat.update({
      channel: channelId,
      ts:      messageTs,
      text:    `✅ Jira 이슈가 생성됐어요: ${issueKey}`,
      blocks:  buildIssueCard(issueKey, newSummary),
    });

    // 스레드에 변경 알림
    await client.chat.postMessage({
      channel:   channelId,
      thread_ts: threadTs,
      text:      `✏️ *${userName}* 님이 이슈 제목을 변경했습니다.\n*${issueKey}* → ${newSummary}`,
    });

  } catch (err) {
    await client.chat.postMessage({
      channel:   channelId,
      thread_ts: threadTs,
      text:      `❌ 제목 변경 실패: ${err.message}`,
    });
  }
});

// ============================================================
// 버튼 액션: Jira에서 열기 (ack만)
// ============================================================
app.action('open_jira', async ({ ack }) => { await ack(); });

// ============================================================
// 메시지 감지: "!무통장 승인 [계약번호]"
// 토스 콘솔에서 가상계좌 입금처리 자동화
// ============================================================
app.message(/^!무통장 승인\s+(\d+)$/, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const reservationId = context.matches[1];

  const loadingMsg = await say({ text: `💳 무통장 입금처리 중... (예약ID: ${reservationId})`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });

  try {
    const { chromium } = require('playwright');
    const email    = process.env.TOSS_CONSOLE_EMAIL;
    const password = process.env.TOSS_CONSOLE_PASSWORD;
    const atoken   = process.env.LIVEANYWHERE_ATOKEN;

    if (!email || !password) throw new Error('TOSS_CONSOLE_EMAIL/PASSWORD가 env.txt에 없어요');
    if (!atoken) throw new Error('LIVEANYWHERE_ATOKEN이 env.txt에 없어요');

    // 1. paymentId 조회
    console.log('[무통장승인] paymentId 조회 중...');
    const payRes = await fetch(
      `https://dev-1-api-gateway.liveanywhere.me/payment/v2/toss/paymentId?reservationId=${reservationId}&paymentAction=PAYMENT`,
      { headers: { 'Content-Type': 'application/json', 'Cookie': `atoken=${atoken}` } }
    );
    if (!payRes.ok) throw new Error(`paymentId 조회 실패: ${payRes.status}`);
    const payData = await payRes.json();
    const paymentId = payData.body?.paymentId;
    if (!paymentId) throw new Error('paymentId가 없어요: ' + JSON.stringify(payData));
    console.log(`[무통장승인] paymentId: ${paymentId}`);

    // 2. Playwright로 토스 콘솔 입금처리
    console.log('[무통장승인] 토스 콘솔 로그인 중...');
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();

    try {
      // 로그인
      await page.goto('https://developers.tosspayments.com/sign-in');
      await page.waitForLoadState('networkidle');
      await page.fill('input[type="email"]', email);
      await page.fill('input[type="password"]', password);
      await page.click('button[type="submit"]');
      await page.waitForLoadState('networkidle');
      console.log('[무통장승인] 로그인 완료, URL:', page.url());

      // 테스트 결제내역 페이지
      await page.goto('https://developers.tosspayments.com/test-payments');
      await page.waitForLoadState('networkidle');
      console.log('[무통장승인] 결제내역 페이지 진입');

      // orderId로 검색
      const searchInput = await page.$('input[placeholder*="주문번호"], input[placeholder*="검색"], input[type="search"]');
      if (searchInput) {
        await searchInput.fill(paymentId);
        await page.keyboard.press('Enter');
        await page.waitForTimeout(2000);
      }

      // 입금처리 버튼 클릭
      const depositBtn = page.locator('button:has-text("입금처리")').first();
      await depositBtn.waitFor({ timeout: 5000 });
      await depositBtn.click();
      await page.waitForTimeout(1500);

      // 확인 팝업
      const confirmBtn = await page.$('button:has-text("확인")');
      if (confirmBtn) {
        await confirmBtn.click();
        await page.waitForTimeout(1500);
      }

      console.log('[무통장승인] ✅ 입금처리 완료!');
      await reply(`✅ 무통장 입금처리 완료!\n📋 예약ID: \`${reservationId}\`\n🔑 paymentId: \`${paymentId}\``);
    } finally {
      await browser.close();
    }
  } catch (err) {
    console.error('[무통장승인 오류]', err.message);
    await reply(`❌ 무통장 입금처리 실패!\n오류: ${err.message}`);
  }
});


// ============================================================
// 메시지 감지: "!무통장 승인 [예약ID]"
// 리브애니웨어 로그인 → atoken 획득 → paymentId 조회 → 토스 콘솔 입금처리
// ============================================================
app.message(/^!무통장 승인\s+(\d+)$/, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const reservationId = context.matches[1];
  const loadingMsg = await say({ text: `💳 무통장 입금처리 중... (예약ID: ${reservationId})`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });

  try {
    const { chromium } = require('playwright');
    const guestEmail    = process.env.GUEST_EMAIL;
    const guestPassword = process.env.GUEST_PASSWORD;
    const tossEmail     = process.env.TOSS_CONSOLE_EMAIL;
    const tossPassword  = process.env.TOSS_CONSOLE_PASSWORD;

    // ── Step 1. 리브애니웨어 로그인 → atoken 획득
    console.log('[무통장승인] 리브애니웨어 로그인 중...');
    const browser = await chromium.launch({ headless: true });
    let atoken = null;

    try {
      const laPage = await browser.newPage();
      await laPage.goto('https://staging-account.liveanywhere.me/?returnUrl=https://staging-www.liveanywhere.me/');
      await laPage.waitForLoadState('networkidle');

      // 이메일/비밀번호 입력
      await laPage.fill('input[type="email"]', guestEmail);
      await laPage.fill('input[type="password"]', guestPassword);
      await laPage.click('button[type="submit"]');
      await laPage.waitForLoadState('networkidle');
      await laPage.waitForTimeout(2000);

      // atoken 쿠키 추출
      const cookies = await laPage.context().cookies();
      console.log('[무통장승인] 전체 쿠키:', cookies.map(c => c.name + '=' + c.value.slice(0,20)).join(', '));
      const atokenCookie = cookies.find(c => c.name === 'atoken');
      atoken = atokenCookie?.value;
      console.log('[무통장승인] atoken 획득:', atoken ? '성공 ' + atoken.slice(0,20) : '실패');
      await laPage.close();
    } catch (e) {
      console.error('[무통장승인] 리브애니웨어 로그인 실패:', e.message);
    }

    if (!atoken) throw new Error('atoken 획득 실패');

    // ── Step 2. paymentId 조회 (staging API 시도)
    console.log('[무통장승인] paymentId 조회 중...');
    let payRes = await fetch(
      `https://staging-1-api-gateway.liveanywhere.me/payment/v2/toss/paymentId?reservationId=${reservationId}&paymentAction=PAYMENT`,
      { headers: { 'Content-Type': 'application/json', 'Cookie': `atoken=${atoken}` } }
    );
    if (!payRes.ok) {
      console.log('[무통장승인] staging API 실패, dev API 시도...');
      payRes = await fetch(
        `https://dev-1-api-gateway.liveanywhere.me/payment/v2/toss/paymentId?reservationId=${reservationId}&paymentAction=PAYMENT`,
        { headers: { 'Content-Type': 'application/json', 'Cookie': `atoken=${atoken}` } }
      );
    }
    if (!payRes.ok) throw new Error(`paymentId 조회 실패: ${payRes.status}`);
    const payData = await payRes.json();
    const paymentId = payData.body?.paymentId;
    if (!paymentId) throw new Error('paymentId 없음: ' + JSON.stringify(payData));
    console.log(`[무통장승인] paymentId: ${paymentId}`);

    // ── Step 3. 토스 콘솔 입금처리
    console.log('[무통장승인] 토스 콘솔 로그인 중...');
    const tossPage = await browser.newPage();

    await tossPage.goto('https://developers.tosspayments.com/sign-in');
    await tossPage.waitForLoadState('networkidle');
    await tossPage.fill('input[type="email"]', tossEmail);
    await tossPage.fill('input[type="password"]', tossPassword);
    await tossPage.click('button[type="submit"]');
    await tossPage.waitForLoadState('networkidle');
    console.log('[무통장승인] 토스 로그인 완료, URL:', tossPage.url());

    await tossPage.goto('https://developers.tosspayments.com/test-payments');
    await tossPage.waitForLoadState('networkidle');
    console.log('[무통장승인] 결제내역 페이지 진입');

    // orderId 검색
    const searchInput = await tossPage.$('input[placeholder*="주문번호"], input[placeholder*="검색"], input[type="search"]');
    if (searchInput) {
      await searchInput.fill(paymentId);
      await tossPage.keyboard.press('Enter');
      await tossPage.waitForTimeout(2000);
    }

    // 입금처리 버튼 클릭
    const depositBtn = tossPage.locator('button:has-text("입금처리")').first();
    await depositBtn.waitFor({ timeout: 8000 });
    await depositBtn.click();
    await tossPage.waitForTimeout(1500);

    // 확인 팝업
    const confirmBtn = await tossPage.$('button:has-text("확인")');
    if (confirmBtn) {
      await confirmBtn.click();
      await tossPage.waitForTimeout(1500);
    }

    await browser.close();
    console.log('[무통장승인] ✅ 입금처리 완료!');
    await reply(`✅ 무통장 입금처리 완료!\n📋 예약ID: \`${reservationId}\`\n🔑 paymentID: \`${paymentId}\``);

  } catch (err) {
    console.error('[무통장승인 오류]', err.message);
    await reply(`❌ 무통장 입금처리 실패!\n오류: ${err.message}`);
  }
});

// ============================================================
// 해외 카드 결제 TC 자동화 함수
// 플로우: 앱 확인 → 계약 탭 → 계약 진행중 건 선택 → 결제 페이지
//         → CDP WebSocket으로 카드정보 입력 → Next → Continue
// ============================================================
async function adbForeignCardPaymentFlow(deviceId, envKey = 'android-staging') {
  const adb         = FIREBASE_CONFIG.ADB_PATH;
  const prefix      = deviceId ? `-s ${deviceId}` : '';
  const packageName = ANDROID_PACKAGES[envKey] || ANDROID_PACKAGES['android-staging'];

  const debugTs    = Date.now();
  const debugShots = process.env.DEBUG_SCREENSHOTS === 'true';
  const debugDir   = debugShots ? `${os.homedir()}/Desktop/foreign_card_${debugTs}` : null;
  if (debugDir) fs.mkdirSync(debugDir, { recursive: true });

  const screenshot = (stepName) => {
    if (!debugShots) return Promise.resolve();
    return new Promise((resolve) => {
      const src  = `/sdcard/debug_fcard_${stepName}.png`;
      const dest = `${debugDir}/${stepName}.png`;
      exec(`${adb} ${prefix} shell screencap -p ${src} && ${adb} ${prefix} pull ${src} ${dest}`,
        (err) => { console.log(err ? `[해외카드] 스크린샷 실패(${stepName})` : `[해외카드] ${dest}`); resolve(); }
      );
    });
  };

  const tap = (x, y, desc) => new Promise((resolve, reject) => {
    console.log(`[해외카드] tap (${x}, ${y}) - ${desc}`);
    exec(`${adb} ${prefix} shell input tap ${x} ${y}`, (err) =>
      err ? reject(new Error(`tap 실패 (${desc}): ${err.message}`)) : resolve()
    );
  });

  const swipe = (x1, y1, x2, y2, duration = 400) => new Promise((resolve) => {
    exec(`${adb} ${prefix} shell input swipe ${x1} ${y1} ${x2} ${y2} ${duration}`, () => resolve());
  });

  // 화면 해상도
  const screenSize = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
      const m = stdout?.match(/(\d+)x(\d+)/);
      resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
    });
  });
  const cx = Math.floor(screenSize.w / 2);

  // ── Step 0. 화면 깨우기 + 앱 상태 확인
  await wakeUpDevice(deviceId);
  await wait(500);

  const foregroundPkg = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell dumpsys window | grep mCurrentFocus`, (err, stdout) => {
      const m = stdout?.match(/\{[^ ]+ [^ ]+ ([^\/}]+)/);
      resolve(m ? m[1].trim() : '');
    });
  });

  const relaunchApp = async () => {
    await adbForceStop(packageName, deviceId).catch(() => {});
    await wait(800);
    await new Promise((resolve, reject) => {
      exec(
        `${adb} ${prefix} shell monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`,
        (err, stdout, stderr) => {
          const out = stdout + stderr;
          (err || out.includes('error') || out.includes('Exception'))
            ? reject(new Error(`앱 실행 실패: ${out}`)) : resolve();
        }
      );
    });
    await adbWaitForForeground(packageName, deviceId, 15000);
    await wait(3000);
  };

  if (foregroundPkg !== packageName) {
    console.log('[해외카드] 앱 미실행 → 실행');
    await relaunchApp();
  } else {
    const dumpCheck = await getUiDump(adb, prefix);
    if (!dumpCheck.includes('동네 · 주변 장소로 검색')) {
      console.log('[해외카드] 게스트 홈화면 아님 → 재실행');
      await relaunchApp();
    } else {
      console.log('[해외카드] 게스트 홈화면 확인 → 재실행 없이 진행');
    }
  }
  await screenshot('01_home');

  // ── Step 1. 계약 탭 tap
  console.log('[해외카드] Step 1: 계약 탭 tap');
  const dump1 = await getUiDump(adb, prefix);
  const contractTab = parseBoundsCenter(dump1,
    /(<node[^>]*text="계약"[^>]*>)/,
    /(<node[^>]*content-desc="계약[^"]*"[^>]*>)/
  );
  if (!contractTab) throw new Error('계약 탭을 찾을 수 없어요');
  await tap(contractTab.x, contractTab.y, '계약 탭');
  await wait(2000);
  await screenshot('02_contract_list');

  // ── Step 2. 계약 진행중 건 선택
  console.log('[해외카드] Step 2: 계약 진행중 건 선택');
  const dump2 = await getUiDump(adb, prefix);
  const contractItem = parseBoundsCenter(dump2,
    /(<node[^>]*text="계약 진행중"[^>]*>)/,
    /(<node[^>]*content-desc="[^"]*계약 진행중[^"]*"[^>]*clickable="true"[^>]*>)/
  );
  if (!contractItem) throw new Error('계약 진행중 건을 찾을 수 없어요');
  await tap(contractItem.x, contractItem.y, '계약 진행중 건');

  // 계약 상세 로딩 대기
  for (let i = 0; i < 15; i++) {
    const dumpCheck = await getUiDump(adb, prefix);
    if (dumpCheck.includes('결제하기') || dumpCheck.includes('보증금') || dumpCheck.includes('카드결제')) {
      console.log(`[해외카드] 계약 상세 로딩 완료 (${i + 1}초)`);
      break;
    }
    console.log(`[해외카드] 계약 상세 로딩 대기... (${i + 1}/15)`);
    await wait(1000);
  }
  await screenshot('03_contract_detail');

  // ── Step 3. 하단 스크롤 → 신용·체크카드 영역 노출
  console.log('[해외카드] Step 3: 하단 스크롤');
  for (let i = 0; i < 3; i++) {
    await swipe(cx, Math.floor(screenSize.h * 0.7), cx, Math.floor(screenSize.h * 0.2), 300);
    await wait(400);
  }
  await screenshot('03_scrolled');

  // ── Step 4. 신용·체크카드 영역 내 더보기 버튼 tap
  console.log('[해외카드] Step 4: 더보기 버튼 tap');
  const dump4 = await getUiDump(adb, prefix);
  const moreBtn = parseBoundsCenter(dump4,
    /(<node[^>]*text="더보기"[^>]*>)/,
    /(<node[^>]*content-desc="더보기[^"]*"[^>]*>)/
  );
  if (!moreBtn) throw new Error('더보기 버튼을 찾을 수 없어요 (신용·체크카드 영역 스크롤 확인 필요)');
  await tap(moreBtn.x, moreBtn.y, '더보기');
  await wait(1500);
  await screenshot('04_more_options');

  // 더보기 목록 하단으로 스크롤 (개발 옵션 등 최상단 항목 피하기)
  await swipe(cx, Math.floor(screenSize.h * 0.7), cx, Math.floor(screenSize.h * 0.4), 300);
  await wait(800);
  await screenshot('04b_more_scrolled');

  // ── Step 5. JCB 카드 선택
  console.log('[해외카드] Step 5: JCB 카드 선택');
  const dump5 = await getUiDump(adb, prefix);
  const jcbBtn = parseBoundsCenter(dump5,
    /(<node[^>]*text="JCB"[^>]*>)/,
    /(<node[^>]*content-desc="JCB[^"]*"[^>]*>)/,
    /(<node[^>]*text="해외 카드"[^>]*>)/,
    /(<node[^>]*content-desc="해외 카드[^"]*"[^>]*>)/
  );
  if (!jcbBtn) throw new Error('JCB 카드 버튼을 찾을 수 없어요');
  await tap(jcbBtn.x, jcbBtn.y, 'JCB 카드');
  await wait(1500);
  await screenshot('05_jcb_selected');

  // ── Step 6. 결제하기 버튼 tap → WebView 결제 페이지 진입
  // Flutter라 text/content-desc 비어있음 → 고정 좌표로 tap
  console.log('[해외카드] Step 6: 결제하기 버튼 tap');
  await tap(519, 2382, '결제하기');
  await wait(3000); // WebView 결제 페이지 로딩 대기
  await screenshot('06_payment_webview');

  // ── Step 8. ADB forward + CDP WebSocket으로 카드 정보 입력
  console.log('[해외카드] Step 8: ADB port forward 설정');
  // inappwebview 소켓 이름은 webview_devtools_remote_{pid} 형태로 동적으로 변함 → 먼저 찾기
  const devtoolsSocket = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell cat /proc/net/unix`, (err, stdout) => {
      const match = stdout?.match(/@(webview_devtools_remote_\d+)/);
      resolve(match ? match[1] : 'webview_devtools_remote');
    });
  });
  console.log(`[해외카드] devtools 소켓: ${devtoolsSocket}`);
  await new Promise((resolve) => {
    exec(`${adb} ${prefix} forward tcp:9222 localabstract:${devtoolsSocket}`, (err, stdout, stderr) => {
      if (err) console.log('[해외카드] forward 실패, 이미 열려있을 수 있음:', stderr);
      resolve();
    });
  });
  await wait(1000);

  // WebView 페이지 목록 조회 → 결제 페이지 찾기
  console.log('[해외카드] CDP 페이지 목록 조회');
  let pageId = null;
  for (let i = 0; i < 10; i++) {
    try {
      const listRes = await fetch('http://localhost:9222/json');
      if (listRes.ok) {
        const pages = await listRes.json();
        console.log(`[해외카드] 페이지 목록 (${pages.length}개):`, pages.map(p => p.url).join(', '));
        const payPage = pages.find(p =>
          p.url.includes('payment') || p.url.includes('checkout') || p.url.includes('pay') || p.type === 'page'
        );
        if (payPage) {
          pageId = payPage.id;
          console.log(`[해외카드] 결제 페이지 찾음: ${payPage.url} (id: ${pageId})`);
          break;
        }
      }
    } catch (e) {
      console.log(`[해외카드] 페이지 조회 재시도 (${i + 1}/10):`, e.message);
    }
    await wait(1000);
  }
  if (!pageId) throw new Error('CDP 결제 페이지를 찾을 수 없어요 (9222 포트 확인 필요)');

  // CDP WebSocket으로 카드 정보 입력
  console.log('[해외카드] Step 8-2: CDP WebSocket 카드 정보 입력');

  const CARD_INFO = {
    numbers: [
      process.env.FOREIGN_CARD_NUM0,
      process.env.FOREIGN_CARD_NUM1,
      process.env.FOREIGN_CARD_NUM2,
      process.env.FOREIGN_CARD_NUM3,
    ],
    expiry: process.env.FOREIGN_CARD_EXPIRY,
  };

  // env.txt 필수값 체크
  if (CARD_INFO.numbers.some(n => !n) || !CARD_INFO.expiry) {
    throw new Error(
      'env.txt에 카드 정보가 없어요.\n' +
      'FOREIGN_CARD_NUM0~3, FOREIGN_CARD_EXPIRY 를 설정해주세요.'
    );
  }

  // OCR로 키패드 숫자 위치 파악
  const getKeypadNumMap = (deviceId) => new Promise((resolve) => {
    const adbPath = FIREBASE_CONFIG.ADB_PATH;
    const prefix = deviceId ? `-s ${deviceId}` : '';
    const tmpSrc = '/sdcard/kp_ocr.png';
    const tmpDst = `${os.tmpdir()}/kp_${Date.now()}.png`;
    const tmpInv = tmpDst.replace('.png', '_inv.png');
    const tmpTsv = tmpInv.replace('.png', '');
    exec(`${adbPath} ${prefix} shell screencap -p ${tmpSrc} && ${adbPath} ${prefix} pull ${tmpSrc} "${tmpDst}"`, (err, stdout, stderr) => {
      console.log('[OCR] screencap err:', err?.message, 'stderr:', stderr?.trim()?.slice(0,80));
      if (err) return resolve({});
      console.log('[OCR] pull 결과:', stdout?.trim()?.slice(0,30));
      const py = [
        'from PIL import Image, ImageOps, ImageEnhance',
        'import csv, json',
        `img = Image.open(r"${tmpDst}")`,
        'w, h = img.size',
        'y_start = int(h * 0.40)',
        'y_end   = int(h * 0.85)',
        'keypad = img.crop((int(w*0.05), y_start, int(w*0.95), y_end))',
        'keypad_inv = ImageOps.invert(keypad.convert("RGB"))',
        'keypad_inv = ImageEnhance.Contrast(keypad_inv).enhance(2.0)',
        'keypad_big = keypad_inv.resize((keypad_inv.width*2, keypad_inv.height*2))',
        `keypad_big.save(r"${tmpInv}")`,
        'import subprocess',
        `subprocess.run(["tesseract", r"${tmpInv}", r"${tmpTsv}", "-l", "eng", "--psm", "6", "tsv"], capture_output=True)`,
        'num_map = {}',
        `f = open(r"${tmpTsv}.tsv")`,
        'for row in csv.DictReader(f, delimiter="\t"):',
        '    if row["level"]=="5" and row["text"].strip() in "0123456789" and float(row["conf"])>30:',
        '        cx = int(row["left"])//2 + int(w*0.05) + int(row["width"])//4',
        '        cy = int(row["top"])//2 + y_start + int(row["height"])//4',
        '        num_map[row["text"].strip()] = [cx, cy]',
        'print(json.dumps(num_map))',
      ].join('\n');
      const pyFile = tmpDst.replace('.png', '.py');
      fs.writeFileSync(pyFile, py);
      exec(`python3 "${pyFile}"`, (err2, stdout2, stderr2) => {
        console.log('[OCR] py stdout:', stdout2?.trim()?.slice(0,200));
        let m = {};
        try { m = JSON.parse(stdout2?.trim() || '{}'); } catch {}
        try { fs.unlinkSync(tmpDst); fs.unlinkSync(tmpInv); fs.unlinkSync(tmpTsv+'.tsv'); fs.unlinkSync(pyFile); } catch {}
        console.log('[OCR] 숫자 맵:', m);
        resolve(m);
      });
    });
  });

  const fillInput = (name, value) => `(function() {
  var el = document.querySelector('input[name="${name}"]');
  if (!el) return 'not found: ${name}';
  Object.defineProperty(el, 'type', { writable: true, configurable: true });
  el.type = 'text';
  var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(el, '${value}');
  var reactKey = Object.keys(el).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternals'));
  if (reactKey) {
    var fiber = el[reactKey];
    if (fiber && fiber.memoizedProps && fiber.memoizedProps.onChange) {
      fiber.memoizedProps.onChange({ target: el, currentTarget: el, nativeEvent: new Event('input') });
    }
  }
  ['input', 'change'].forEach(function(evt) {
    el.dispatchEvent(new Event(evt, { bubbles: true, cancelable: true }));
  });
  return el.value;
})()`;

  const cdpEval = (wsUrl, expression, timeoutMs = 8000) => new Promise((resolve, reject) => {
    const WebSocket = require('ws');
    const ws = new WebSocket(wsUrl);
    ws.on('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression } }));
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.id === 1) { ws.close(); resolve(msg.result?.result?.value); }
    });
    ws.on('error', (err) => reject(new Error(err.message)));
    setTimeout(() => { ws.close(); reject(new Error('CDP 타임아웃')); }, timeoutMs);
  });

  const wsUrl = `ws://localhost:9222/devtools/page/${pageId}`;
  const cardFields = [
    { name: 'cardNumber.0', value: CARD_INFO.numbers[0] },
    { name: 'cardNumber.1', value: CARD_INFO.numbers[1] },
    { name: 'cardNumber.2', value: CARD_INFO.numbers[2] },
    { name: 'cardNumber.3', value: CARD_INFO.numbers[3] },
    { name: 'cardExpiry',   value: CARD_INFO.expiry },
  ];

  for (const { name, value } of cardFields) {
    const isPassword = ['cardNumber.0', 'cardNumber.3'].includes(name);
    if (isPassword) {
      // password 타입 → CDP로 필드 포커스 → OCR+ADB tap
      await cdpEval(wsUrl, `document.querySelector('input[name="${name}"]').click()`);
      await wait(800);
      const numMap = await getKeypadNumMap(deviceId);
      console.log(`[해외카드] ${name} OCR 숫자맵:`, numMap);
      for (const d of value) {
        const pos = numMap[d];
        if (!pos) throw new Error(`키패드에서 숫자 ${d}를 찾을 수 없어요 (OCR 실패)`);
        await new Promise((resolve, reject) => {
          exec(`${FIREBASE_CONFIG.ADB_PATH} -s ${deviceId} shell input tap ${pos[0]} ${pos[1]}`, (err) =>
            err ? reject(err) : resolve()
          );
        });
        await wait(400);
      }
      console.log(`[해외카드] ${name} = ${value} → OCR tap 완료`);
    } else {
      const result = await cdpEval(wsUrl, fillInput(name, value));
      console.log(`[해외카드] ${name} = ${value} → ${result}`);
    }
    await wait(300);
  }
  await screenshot('06_card_filled');
  await wait(500);

  // ── Step 9. [Required] 체크박스 클릭 → Next 버튼 클릭
  console.log('[해외카드] Step 9: [Required] 체크박스 클릭');
  await cdpEval(wsUrl, `
    (function() {
      var el = Array.from(document.querySelectorAll('input[type=checkbox]')).find(c => !c.checked);
      if (el) { el.click(); return 'checked'; }
      var label = Array.from(document.querySelectorAll('label,div')).find(e => e.textContent.includes('Required'));
      if (label) { label.click(); return 'label clicked'; }
      return 'not found';
    })()
  `);
  await wait(500);

  console.log('[해외카드] Step 9: Next 버튼 클릭');
  await cdpEval(wsUrl, `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Next')?.click()`);
  await wait(2000);
  await screenshot('07_after_next');

  // ── Step 10. Continue 버튼 클릭 (팝업 있을 때만)
  console.log('[해외카드] Step 10: Continue 버튼 확인');
  const hasContinue = await cdpEval(wsUrl,
    `!!Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Continue')`
  ).catch(() => false);

  if (hasContinue) {
    console.log('[해외카드] Continue 팝업 있음 → 클릭');
    await cdpEval(wsUrl, `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Continue')?.click()`);
    await wait(2000);
    await screenshot('08_after_continue');
  } else {
    console.log('[해외카드] Continue 팝업 없음 → 스킵');
  }

  // ── Step 11. 결제 완료 확인
  console.log('[해외카드] Step 11: 결제 완료 확인');
  for (let i = 0; i < 10; i++) {
    const dumpCheck = await getUiDump(adb, prefix);
    if (dumpCheck.includes('결제 완료') || dumpCheck.includes('계약 완료') || dumpCheck.includes('Payment Complete')) {
      console.log(`[해외카드] ✅ 결제 완료 확인! (${i + 1}초)`);
      break;
    }
    await wait(1000);
  }
  await screenshot('09_complete');

  // ADB forward 해제
  await new Promise((resolve) => {
    exec(`${adb} ${prefix} forward --remove tcp:9222`, () => resolve());
  });

  console.log('[해외카드] ✅ 해외 카드 결제 완료!');
  return { success: true, debugDir };
}

// ============================================================
// 메시지 감지: "!stg/dev/prod 해외카드결제"
// ============================================================
app.message(/^!(stg|dev|prod)\s+해외카드결제$/, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const envAlias = context.matches[1].toLowerCase();
  const envConf  = ENV_CONFIG[envAlias];
  if (!envConf) return say({ text: `❌ 지원하지 않는 환경이에요: ${envAlias}`, thread_ts: message.ts });

  const devices     = getConnectedDevices();
  const guestDevice = process.env.ADB_GUEST_DEVICE;
  const gDevice     = guestDevice ? devices.find(d => d === guestDevice) || devices[0] : devices[0];
  if (!gDevice) return say({ text: '❌ 게스트 단말이 연결되지 않았어요.', thread_ts: message.ts });

  if (!acquireLock()) {
    return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });
  }

  const loadingMsg = await say({ text: `💳 해외 카드 결제 TC 진행 중... (\`${envAlias}\`)`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });
  const startTime = Date.now();

  try {
    const result  = await adbForeignCardPaymentFlow(gDevice, envConf.envKey);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[해외카드TC] ✅ 완료! | ${elapsed}초`);
    await reply(`✅ 해외 카드 결제 TC 완료!\n🌐 환경: \`${envAlias}\`\n⏱️ 소요시간: ${elapsed}초`);

    if (result?.debugDir) {
      const filePath = `${result.debugDir}/09_complete.png`;
      if (fs.existsSync(filePath)) {
        try {
          await app.client.files.uploadV2({
            channel_id: message.channel,
            thread_ts:  loadingMsg.ts,
            file:       fs.createReadStream(filePath),
            filename:   '09_complete.png',
            title:      '💳 해외 카드 결제 완료',
          });
        } catch (e) { console.log('[해외카드TC 업로드 실패]', e.message); }
      }
    }
  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error('[해외카드TC 오류]', err.stack || err.message);
    await reply(`❌ 해외 카드 결제 TC 실패! (${elapsed}초)\n오류: ${err.message}`);
  } finally {
    releaseLock();
  }
});

// ============================================================
// 예약 취소 TC 자동화 함수
// 플로우: 앱 상태 확인 → 계약 탭 → 최신 계약 선택 → 취소 버튼 → 취소 사유 → 확인 → 완료
// ============================================================
async function adbCancelContractFlow(deviceId, envKey = 'android-staging', contractStatus = '계약 요청', checkInDate = null) {
  const adb    = FIREBASE_CONFIG.ADB_PATH;
  const prefix = deviceId ? `-s ${deviceId}` : '';
  const packageName = ANDROID_PACKAGES[envKey] || ANDROID_PACKAGES['android-staging'];

  const debugTs   = Date.now();
  const debugShots = process.env.DEBUG_SCREENSHOTS === 'true';
  const debugDir  = debugShots ? `${os.homedir()}/Desktop/cancel_debug_${debugTs}` : null;
  if (debugDir) fs.mkdirSync(debugDir, { recursive: true });

  const screenshot = (stepName) => {
    if (!debugShots) return Promise.resolve();
    return new Promise((resolve) => {
      const src  = `/sdcard/debug_cancel_${stepName}.png`;
      const dest = `${debugDir}/${stepName}.png`;
      exec(`${adb} ${prefix} shell screencap -p ${src} && ${adb} ${prefix} pull ${src} ${dest}`,
        (err) => { console.log(err ? `[예약취소] 스크린샷 실패(${stepName})` : `[예약취소] ${dest}`); resolve(); }
      );
    });
  };

  const tap = (x, y, desc) => new Promise((resolve, reject) => {
    console.log(`[예약취소] tap (${x}, ${y}) - ${desc}`);
    exec(`${adb} ${prefix} shell input tap ${x} ${y}`, (err) =>
      err ? reject(new Error(`tap 실패 (${desc}): ${err.message}`)) : resolve()
    );
  });

  const swipe = (x1, y1, x2, y2, duration = 400) => new Promise((resolve) => {
    exec(`${adb} ${prefix} shell input swipe ${x1} ${y1} ${x2} ${y2} ${duration}`, () => resolve());
  });

  // 화면 해상도
  const screenSize = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell wm size`, (err, stdout) => {
      const m = stdout?.match(/(\d+)x(\d+)/);
      resolve(m ? { w: parseInt(m[1]), h: parseInt(m[2]) } : { w: 1080, h: 2640 });
    });
  });
  const cx = Math.floor(screenSize.w / 2);

  // ── Step 0. 화면 깨우기 + 앱 상태 확인
  await wakeUpDevice(deviceId);
  await wait(500);

  const foregroundPkg = await new Promise((resolve) => {
    exec(`${adb} ${prefix} shell dumpsys window | grep mCurrentFocus`, (err, stdout) => {
      const m = stdout?.match(/\{[^ ]+ [^ ]+ ([^\/}]+)/);
      resolve(m ? m[1].trim() : '');
    });
  });

  const relaunchApp = async () => {
    await adbForceStop(packageName, deviceId).catch(() => {});
    await wait(800);
    await new Promise((resolve, reject) => {
      exec(
        `${adb} ${prefix} shell monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`,
        (err, stdout, stderr) => {
          const out = stdout + stderr;
          (err || out.includes('error') || out.includes('Exception'))
            ? reject(new Error(`앱 실행 실패: ${out}`)) : resolve();
        }
      );
    });
    await adbWaitForForeground(packageName, deviceId, 15000);
    await wait(3000);
  };

  if (foregroundPkg !== packageName) {
    console.log('[예약취소] 앱 미실행 → 실행');
    await relaunchApp();
  } else {
    const dumpCheck = await getUiDump(adb, prefix);
    if (dumpCheck.includes('동네 · 주변 장소로 검색')) {
      console.log('[예약취소] 게스트 홈화면 확인 → 재실행 없이 진행');
    } else {
      console.log('[예약취소] 홈화면 아님 → 앱 재실행');
      await relaunchApp();
    }
  }
  await screenshot('01_home');

  // ── Step 1. 계약 탭 tap
  console.log('[예약취소] Step 1: 계약 탭 tap');
  const dump1 = await getUiDump(adb, prefix);
  const contractTab = parseBoundsCenter(dump1,
    /(<node[^>]*text="계약"[^>]*>)/,
    /(<node[^>]*content-desc="계약[^"]*"[^>]*>)/
  );
  if (!contractTab) throw new Error('계약 탭을 찾을 수 없어요');
  await tap(contractTab.x, contractTab.y, '계약 탭');
  await wait(2000);
  await screenshot('02_contract_list');

  // ── Step 2. 진행중인 계약 탭 → 최신 건 선택
  console.log(`[예약취소] Step 2: "${contractStatus}" 상태 최신 건 선택`);
  const dump2 = await getUiDump(adb, prefix);

  // 진행중인 계약 탭 선택
  const inProgressTab = parseBoundsCenter(dump2,
    /(<node[^>]*text="진행중인 계약"[^>]*>)/,
    /(<node[^>]*content-desc="진행중인 계약[^"]*"[^>]*>)/
  );
  if (inProgressTab) {
    await tap(inProgressTab.x, inProgressTab.y, '진행중인 계약 탭');
    await wait(1500);
  }

  // 해당 상태값 + 날짜로 계약 카드 찾기
  const dump3 = await getUiDump(adb, prefix);

  let targetContract = null;

  if (checkInDate) {
    // 날짜 지정: dump에서 상태값과 날짜가 가까운 노드 찾기
    // dump 텍스트에서 해당 날짜 포함 구간에서 상태값 확인
    console.log(`[예약취소] 날짜 필터: "${checkInDate}" + "${contractStatus}"`);
    // dump를 줄 단위로 나눠서 날짜 근처의 상태값 카드 찾기
    const dateIdx = dump3.indexOf(checkInDate);
    if (dateIdx === -1) throw new Error(`"${checkInDate}" 날짜의 계약을 찾을 수 없어요`);
    // 날짜 앞 2000자 범위에서 해당 상태값 노드 찾기
    const searchRange = dump3.substring(Math.max(0, dateIdx - 2000), dateIdx + 500);
    const statusPattern = new RegExp(`(<node[^>]*content-desc="${contractStatus}[^"]*"[^>]*>)`);
    const statusPatternText = new RegExp(`(<node[^>]*text="${contractStatus}"[^>]*>)`);
    targetContract = parseBoundsCenter(searchRange, statusPattern, statusPatternText);
    if (!targetContract) throw new Error(`"${checkInDate}" + "${contractStatus}" 계약을 찾을 수 없어요`);
  } else {
    // 날짜 미지정: 해당 상태의 첫 번째 건
    const statusPattern = new RegExp(`(<node[^>]*content-desc="${contractStatus}[^"]*"[^>]*>)`);
    const statusPatternText = new RegExp(`(<node[^>]*text="${contractStatus}"[^>]*>)`);
    targetContract = parseBoundsCenter(dump3, statusPattern, statusPatternText);
    if (!targetContract) throw new Error(`"${contractStatus}" 상태의 계약 건을 찾을 수 없어요`);
  }

  console.log(`[예약취소] 계약 건 좌표: (${targetContract.x}, ${targetContract.y})`);
  await tap(targetContract.x, targetContract.y, `${contractStatus} 계약 건`);

  // 계약 상세 로딩 대기
  for (let i = 0; i < 15; i++) {
    const dumpCheck = await getUiDump(adb, prefix);
    if (dumpCheck.includes('계약 취소') || dumpCheck.includes('결제하기') || dumpCheck.includes('보증금')) {
      console.log(`[예약취소] 계약 상세 로딩 완료 (${i + 1}초)`);
      break;
    }
    await wait(1000);
  }
  await screenshot('03_contract_detail');

  // ── Step 3. 하단 스크롤 → 계약 취소 버튼
  console.log('[예약취소] Step 3: 하단 스크롤');
  for (let i = 0; i < 5; i++) {
    await swipe(cx, Math.floor(screenSize.h * 0.7), cx, Math.floor(screenSize.h * 0.2), 300);
    await wait(400);
  }
  await screenshot('04_scrolled');

  // ── Step 4. 계약 취소 버튼 tap
  console.log('[예약취소] Step 4: 계약 취소 버튼 tap');
  const dump4 = await getUiDump(adb, prefix);
  const cancelBtn = parseBoundsCenter(dump4,
    /(<node[^>]*text="계약 취소"[^>]*>)/,
    /(<node[^>]*content-desc="계약 취소[^"]*"[^>]*>)/
  );
  if (!cancelBtn) throw new Error('계약 취소 버튼을 찾을 수 없어요');
  await tap(cancelBtn.x, cancelBtn.y, '계약 취소');
  // 취소 사유 화면 로딩 대기
  for (let i = 0; i < 10; i++) {
    const dumpCheck = await getUiDump(adb, prefix);
    if (dumpCheck.includes('취소 사유') || dumpCheck.includes('계약을 취소')) {
      console.log(`[예약취소] 취소 사유/팝업 화면 로딩 완료 (${i + 1}초)`);
      break;
    }
    await wait(1000);
  }
  await screenshot('05_cancel_popup');

  // ── Step 5. 팝업 또는 취소 사유 화면 확인
  console.log('[예약취소] Step 5: 팝업 또는 취소 사유 화면 확인');
  const dump5 = await getUiDump(adb, prefix);

  // 팝업이 있으면 확인 클릭
  if (dump5.includes('계약을 취소') || dump5.includes('계약 취소하기')) {
    const cancelConfirmBtn = parseBoundsCenter(dump5,
      /(<node[^>]*text="계약 취소"[^>]*class="android\.widget\.Button"[^>]*>)/,
      /(<node[^>]*class="android\.widget\.Button"[^>]*text="계약 취소"[^>]*>)/
    );
    if (cancelConfirmBtn) {
      await tap(cancelConfirmBtn.x, cancelConfirmBtn.y, '팝업 계약 취소');
      await wait(2000);
    }
  } else {
    console.log('[예약취소] 팝업 없음 → 바로 취소 사유 화면');
  }
  await screenshot('06_cancel_reason');

  // ── Step 6. 취소 사유 선택 → "계획이 변경/취소 되었어요." 선택
  console.log('[예약취소] Step 6: 취소 사유 선택');
  const dump6 = await getUiDump(adb, prefix);
  const reasonBtn = parseBoundsCenter(dump6,
    /(<node[^>]*text="계획이 변경\/취소 되었어요\."[^>]*>)/,
    /(<node[^>]*text="다른 집으로 계약할래요\."[^>]*>)/
  );
  if (!reasonBtn) throw new Error('취소 사유 버튼을 찾을 수 없어요');
  await tap(reasonBtn.x, reasonBtn.y, '취소 사유 선택');
  await wait(800);

  await wait(500);
  await screenshot('07_reason_selected');

  // ── Step 7. 계약 취소 버튼 tap (계약 요청/진행중) 또는 다음 버튼 (계약 확정)
  console.log('[예약취소] Step 7: 취소 진행 버튼 tap');
  const dump7 = await getUiDump(adb, prefix);

  // 계약 확정인 경우 다음 버튼, 그 외는 계약 취소 버튼
  const nextBtn = parseBoundsCenter(dump7,
    /(<node[^>]*text="다음"[^>]*class="android\.widget\.Button"[^>]*>)/,
    /(<node[^>]*class="android\.widget\.Button"[^>]*text="다음"[^>]*>)/
  );
  const cancelSubmitBtn = parseBoundsCenter(dump7,
    /(<node[^>]*text="계약 취소"[^>]*class="android\.widget\.Button"[^>]*>)/,
    /(<node[^>]*class="android\.widget\.Button"[^>]*text="계약 취소"[^>]*>)/
  );

  if (nextBtn) {
    // 계약 확정: 다음 → 확인 화면
    await tap(nextBtn.x, nextBtn.y, '다음');
    await wait(2000);
    await screenshot('08_confirm_screen');

    // 하단 스크롤
    for (let i = 0; i < 3; i++) {
      await swipe(cx, Math.floor(screenSize.h * 0.7), cx, Math.floor(screenSize.h * 0.2), 300);
      await wait(400);
    }
    await screenshot('09_scrolled_confirm');

    // 확인 체크박스
    const dump9 = await getUiDump(adb, prefix);
    const checkBox = parseBoundsCenter(dump9,
      /(<node[^>]*text="위 내용을 모두 확인하였습니다[^"]*"[^>]*>)/,
      /(<node[^>]*content-desc="위 내용을 모두 확인하였습니다[^"]*"[^>]*>)/
    );
    if (checkBox) {
      await tap(checkBox.x, checkBox.y, '확인 체크박스');
      await wait(800);
    }

    // 취소하기 버튼
    const dump10 = await getUiDump(adb, prefix);
    const doCancel = parseBoundsCenter(dump10,
      /(<node[^>]*text="취소하기"[^>]*class="android\.widget\.Button"[^>]*>)/,
      /(<node[^>]*class="android\.widget\.Button"[^>]*text="취소하기"[^>]*>)/
    );
    if (!doCancel) throw new Error('취소하기 버튼을 찾을 수 없어요');
    await tap(doCancel.x, doCancel.y, '취소하기');
    await wait(2000);
  } else if (cancelSubmitBtn) {
    // 계약 요청/진행중: 바로 계약 취소 버튼
    await tap(cancelSubmitBtn.x, cancelSubmitBtn.y, '계약 취소');
    await wait(2000);
  } else {
    throw new Error('취소 진행 버튼을 찾을 수 없어요');
  }
  await screenshot('11_complete_popup');

  // ── Step 11. 완료 팝업 확인 버튼 tap
  console.log('[예약취소] Step 11: 완료 팝업 확인');
  const dump11 = await getUiDump(adb, prefix);
  const completeOk = parseBoundsCenter(dump11,
    /(<node[^>]*text="확인"[^>]*class="android\.widget\.Button"[^>]*>)/,
    /(<node[^>]*class="android\.widget\.Button"[^>]*text="확인"[^>]*>)/
  );
  if (completeOk) {
    await tap(completeOk.x, completeOk.y, '완료 확인');
    await wait(1500);
  } else {
    console.log('[예약취소] 완료 팝업 없음 (계약 요청/진행중)');
    await wait(1000);
  }

  // ── Step 12. 앱 종료 후 재실행
  console.log('[예약취소] Step 12: 앱 종료 후 재실행');
  await adbForceStop(packageName, deviceId).catch(() => {});
  await wait(800);
  await new Promise((resolve, reject) => {
    exec(
      `${adb} ${prefix} shell monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`,
      (err, stdout, stderr) => {
        const out = stdout + stderr;
        (err || out.includes('error') || out.includes('Exception'))
          ? reject(new Error(`앱 실행 실패: ${out}`)) : resolve();
      }
    );
  });
  await adbWaitForForeground(packageName, deviceId, 15000);
  await wait(3000);

  console.log('[예약취소] ✅ 예약 취소 완료!');
  return { success: true, debugDir };
}

// ============================================================
// 메시지 감지: "!stg/dev/prod 계약요청취소 / 계약진행중취소 / 계약확정취소"
// ============================================================
app.message(/^!(stg|dev|prod)\s+(?:(\d{1,2}월\d{1,2}일)\s+)?(계약요청|계약진행중|계약확정)\s*취소$/, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const envAlias = context.matches[1].toLowerCase();
  const dateInput = context.matches[2] || null; // ex) "5월27일"
  const statusAlias = context.matches[3];
  const envConf  = ENV_CONFIG[envAlias];
  if (!envConf) return say({ text: `❌ 지원하지 않는 환경이에요: ${envAlias}`, thread_ts: message.ts });

  // 상태값 매핑
  const statusMap = {
    '계약요청':   '계약 요청',
    '계약진행중': '계약 진행중',
    '계약확정':   '계약 확정',
  };
  const contractStatus = statusMap[statusAlias];
  // "5월27일" → "5월 27일" 변환 (dump 텍스트 형식에 맞춤)
  const checkInDate = dateInput ? dateInput.replace(/(\d{1,2}월)(\d{1,2}일)/, '$1 $2') : null;

  const devices   = getConnectedDevices();
  const guestDevice = process.env.ADB_GUEST_DEVICE;
  const gDevice   = guestDevice ? devices.find(d => d === guestDevice) || devices[0] : devices[0];
  if (!gDevice) return say({ text: '❌ 게스트 단말이 연결되지 않았어요.', thread_ts: message.ts });

  if (!acquireLock()) {
    return say({ text: '⚠️ 이미 디바이스 작업이 진행 중이에요. 잠시 후 다시 시도해주세요.', thread_ts: message.ts });
  }

  const loadingMsg = await say({ text: `🔄 ${contractStatus} 취소 진행 중...`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });
  const startTime = Date.now();

  try {
    const result  = await adbCancelContractFlow(gDevice, envConf.envKey, contractStatus, checkInDate);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[예약취소TC] ✅ 완료! | ${elapsed}초`);
    await reply(`✅ ${contractStatus} 취소 완료!\n⏱️ 소요시간: ${elapsed}초`);
  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error('[예약취소TC 오류]', err.message);
    await reply(`❌ ${contractStatus} 취소 실패! (${elapsed}초)\n오류: ${err.message}`);
  } finally {
    releaseLock();
  }
});

// ============================================================
// 전역 헬퍼
// ============================================================
const won = (n) => Math.round(n).toLocaleString('ko-KR') + '원';

function calcCore({ nights, adultCount = 1, childCount = 0,
  dayPrice, basePax, extraCharge, utilFee, cleanFee, deposit, gRate, hRate,
  gORate = null, checkIn = null, periodDiscountRates = [], periodPrices = [],
  isBusinessShortTerm = false, isShortTerm = false,
  petCleanFee = 0, petCount = 0 }) {
  const ceil1    = (n) => Math.ceil(Math.round(n * 1e10) / 1e10);
  const gRRate   = gRate;                      // 임대 수수료율
  const gORRate  = gORate !== null ? gORate : gRate; // 기타 수수료율 (없으면 gRate 사용)
  const extraPax = Math.max((adultCount + childCount) - basePax, 0);

  // 임대사업자 + 단기월세 + 58박 이상이면 기간할인/성수기 미적용
  const applySpecialPricing = !(isBusinessShortTerm && nights >= 58);

  // 날짜별 임대료 계산 (period_prices, period_discount_rates 반영)
  let baseRent = 0;
  if (checkIn && applySpecialPricing && (periodDiscountRates.length > 0 || periodPrices.length > 0)) {
    const ci = new Date(checkIn);
    for (let i = 0; i < nights; i++) {
      const d = new Date(ci); d.setDate(d.getDate() + i);
      const y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate();
      const inRange = (s, e) =>
        (y > s.year || (y === s.year && m > s.month) || (y === s.year && m === s.month && day >= s.date)) &&
        (y < e.year || (y === e.year && m < e.month) || (y === e.year && m === e.month && day <= e.date));
      const pp = periodPrices.find(p => inRange(p.start_date, p.end_date));
      if (pp) { baseRent += pp.price.amount; continue; }
      const dr = periodDiscountRates.find(p => inRange(p.start_date, p.end_date));
      baseRent += dr ? Math.round(dayPrice * (1 - dr.discount_rate)) : dayPrice;
    }
  } else {
    baseRent = dayPrice * nights;
  }

  const extraCost = extraPax * extraCharge * nights;
  const totalRent = baseRent + extraCost;
  const totalUtil  = utilFee * nights;
  const totalClean = cleanFee + (petCount > 0 ? petCleanFee : 0);
  const totalOther = totalUtil + totalClean;
  // 임대 서비스수수료: 단기월세면 최대 87박 * dayPrice 기준, 아니면 totalRent 전체에 gRate
  const extraPaxCost = Math.max((adultCount + childCount) - basePax, 0) * extraCharge;
  const svcR = isShortTerm
    ? ceil1(Math.min(nights, 87) * (dayPrice + extraPaxCost) * gRRate)
    : ceil1(totalRent * gRRate);
  const svcO      = ceil1(totalOther * gORRate);
  const svcTotal  = svcR + svcO;
  const guestNodep = totalRent + totalOther + svcTotal;
  const guestTotal = guestNodep + deposit;
  const hSvc      = ceil1(totalRent * hRate) + ceil1(totalOther * hRate);
  const hostTotal = totalRent + totalOther - hSvc;
  return { baseRent, extraCost, totalRent, totalUtil, totalClean, totalOther,
           svcR, svcO, svcTotal, guestNodep, guestTotal, deposit, hSvc, hostTotal };
}

// ============================================================
// calcCore — 계산기 공식 (index.html dCalcCore VER1 기준)
// ============================================================

// ============================================================
// 메시지 감지: "!stg/dev/prod [N박] [성인N] [어린이N] [유아N] 금액확인 [숙소ID]"
// ============================================================
app.message(/^!(stg|dev|prod)\s+(?:(\d+)박\s+)?(?:성인(\d+)\s+)?(?:어린이(\d+)\s+)?(?:유아(\d+)\s+)?(?:반려동물(\d+)\s+)?금액확인\s+(\d+)$/i, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const envAlias        = context.matches[1].toLowerCase();
  const nights          = context.matches[2] ? parseInt(context.matches[2]) : 6;
  const adultCount      = context.matches[3] ? parseInt(context.matches[3]) : 1;
  const childCount      = context.matches[4] ? parseInt(context.matches[4]) : 0;
  const infantCount     = context.matches[5] ? parseInt(context.matches[5]) : 0;
  const petCount        = context.matches[6] ? parseInt(context.matches[6]) : 0;
  const accommodationId = context.matches[7];
  const envConf = ENV_CONFIG[envAlias];
  if (!envConf) return say({ text: `❌ 지원하지 않는 환경이에요: ${envAlias}`, thread_ts: message.ts });

  const API_BASE = envConf.apiBase;
  const fmtDate  = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;

  const loadingMsg = await say({ text: `🔍 금액확인 중... (숙소 ID: ${accommodationId}, ${nights}박)`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });

  try {
    // ── [A] 숙소 등록값 조회
    const accRes  = await fetch(`${API_BASE}/v2/accommodations/${accommodationId}`);
    if (!accRes.ok) throw new Error(`숙소 조회 실패: ${accRes.status}`);
    const accBody = (await accRes.json()).body;

    const sections   = accBody.price_sections || [];
    const daySection = sections.find(s => nights >= s.start_day && (s.end_day === 0 || nights <= s.end_day)) || sections[sections.length - 1];
    const dayPrice   = daySection?.day_price?.amount || accBody.default_price?.amount || 0;
    const basePax    = accBody.guests_count ?? 1;
    const extraCharge = accBody.has_guest_extra_charge ? (accBody.guest_extra_charge?.amount || 0) : 0;
    const utilFee    = accBody.utility_fee_information?.utility_fee_include ? 0 : (accBody.utility_fee_information?.utility_fee?.amount || 0);
    const cleanFee   = accBody.cleaning_fee_information?.cleaning_fee_include ? 0 : (accBody.cleaning_fee_information?.cleaning_fee?.amount || 0);
    const petCleanFee = accBody.cleaning_fee_information?.pet_cleaning_fee?.amount || 0;
    const depSection = (accBody.security_deposit_sections || []).find(s => nights >= s.start_day && (s.end_day === 0 || nights <= s.end_day));
    const deposit    = depSection?.security_deposit_include ? 0 : (depSection?.security_deposit || 0);
    const gRate      = accBody.guest_service_fee_rate || 0;
    const hRate      = accBody.host_service_fee_rate  || 0;
    const discountRates = accBody.period_discount_rates || [];
    const periodPrices  = accBody.period_prices || [];
    const isBusinessShortTerm = accBody.business_type === 'BUSINESS' && accBody.allows_short_term_rental === true;
    const isShortTerm = accBody.allows_short_term_rental === true;
    console.log(`[금액확인] isBusinessShortTerm: ${isBusinessShortTerm}, isShortTerm: ${isShortTerm}, nights: ${nights}`);

    // ── [B] 게스트 디바이스에서 priceOption 쿠키 읽기
    let currentPriceOption = 'FINAL';
    try {
      const adb    = FIREBASE_CONFIG.ADB_PATH;
      const guestDevice = process.env.ADB_GUEST_DEVICE;
      const prefix = guestDevice ? `-s ${guestDevice}` : '';
      const packageName = ANDROID_PACKAGES[envConf.envKey];

      const devtoolsSocket = await new Promise((resolve) => {
        exec(`${adb} ${prefix} shell cat /proc/net/unix`, (err, stdout) => {
          const match = stdout?.match(/@(webview_devtools_remote_\d+)/);
          resolve(match ? match[1] : null);
        });
      });

      if (devtoolsSocket) {
        await new Promise((resolve) => {
          exec(`${adb} ${prefix} forward tcp:9223 localabstract:${devtoolsSocket}`, () => resolve());
        });
        await new Promise(r => setTimeout(r, 500));

        const pagesRes = await fetch('http://localhost:9223/json').catch(() => null);
        if (pagesRes?.ok) {
          const pages = await pagesRes.json().catch(() => []);
          const page  = pages.find(p => p.url?.includes('liveanywhere.me') && p.type === 'page');
          if (page) {
            const WebSocket = require('ws');
            const cookieVal = await new Promise((resolve) => {
              const ws = new WebSocket(page.webSocketDebuggerUrl, { headers: { Origin: 'http://localhost' } });
              ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.cookie' } })));
              ws.on('message', (raw) => { const msg = JSON.parse(raw); if (msg.id === 1) { ws.close(); resolve(msg.result?.result?.value || ''); } });
              ws.on('error', () => resolve(''));
              setTimeout(() => resolve(''), 3000);
            });
            const match = cookieVal.match(/liveanywhere_price_option=([^;]+)/);
            if (match) currentPriceOption = match[1].trim();
          }
        }
        exec(`${adb} ${prefix} forward --remove tcp:9223`, () => {});
      }
      console.log(`[금액확인] priceOption: ${currentPriceOption}`);
    } catch (e) {
      console.log('[금액확인] 쿠키 읽기 실패 (FINAL 기본값 사용):', e.message);
    }

    // ── [C] API 계산 (FINAL / NORMAL / SUPPLY)
    const ci = new Date(); ci.setDate(ci.getDate() + 7);
    const co = new Date(ci); co.setDate(co.getDate() + nights);

    const apiResults = {};
    for (const opt of ['FINAL', 'NORMAL', 'SUPPLY']) {
      const res = await fetch(`${API_BASE}/v1/accommodations/${accommodationId}/prices/calculate/range`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ start_date: fmtDate(ci), end_date: fmtDate(co),
          currency: 'KRW', adult_count: adultCount, child_count: childCount,
          infant_count: infantCount, pet_count: petCount, price_option: opt }),
      });
      apiResults[opt] = (await res.json()).body?.priceSummary || null;
    }
    const psF = apiResults['FINAL'], psN = apiResults['NORMAL'], psS = apiResults['SUPPLY'];

    const apiSupplyBase = psN?.supply_price?.amount || 0;
    const apiExtraCharge = psN?.total_guest_extra_charge?.amount || 0;
    const apiSupply   = apiSupplyBase + apiExtraCharge;
    const apiUtil     = psN?.utility_fee_information?.utility_fee?.amount || 0;
    const apiClean    = psN?.cleaning_fee_information?.total_cleaning_fee?.amount || 0;
    const apiSvcRent  = psN?.guest_service_fee_detail?.accommodation_service_fee?.amount || 0;
    const apiSvcOther = psN?.guest_service_fee_detail?.additional_service_fee?.amount || 0;
    const apiSvcTot   = psN?.guest_service_fee_detail?.total_guest_service_fee?.amount || 0;
    const apiDeposit  = psN?.security_deposit?.amount || 0;
    const apiFinalF   = psF?.final_price?.amount || 0;
    const apiFinalN   = psN?.final_price?.amount || 0;
    const apiFinalS   = psS?.final_price?.amount || 0;
    const apiTotalF   = psF?.total_price?.amount || 0;
    const apiTotalN   = psN?.total_price?.amount || 0;
    const apiTotalS   = psS?.total_price?.amount || 0;

    // ── [D] 계산기 계산
    const totalCleanFee = cleanFee + (petCount > 0 ? petCleanFee : 0);

    // 기타 수수료율: API additional_service_fee 역산 (반려동물 청소비 포함)
    const totalOtherForRate = (utilFee * nights) + totalCleanFee;
    const apiAddSvcFee = psN?.guest_service_fee_detail?.additional_service_fee?.amount || 0;
    const gORate = totalOtherForRate > 0 ? apiAddSvcFee / totalOtherForRate : gRate;
    console.log(`[금액확인] gORate 역산: ${apiAddSvcFee} / ${totalOtherForRate} = ${gORate}`);
    const calc = calcCore({ nights, adultCount, childCount,
      dayPrice, basePax, extraCharge, utilFee, cleanFee: totalCleanFee, deposit, gRate, hRate,
      gORate, checkIn: ci, periodDiscountRates: discountRates, periodPrices, isBusinessShortTerm, isShortTerm });
    const calcTotalRent  = calc.totalRent;
    const calcTotalUtil  = calc.totalUtil;
    const calcTotalClean = calc.totalClean;
    const calcSvcR = calc.svcR, calcSvcO = calc.svcO, calcSvcTot = calc.svcTotal;
    const calcFinal = calc.guestNodep;
    const calcTotal = calc.guestTotal;

    // 현재 옵션 기준 실이용/총결제
    const apiOptFinal = currentPriceOption === 'SUPPLY' ? apiFinalS : currentPriceOption === 'NORMAL' ? apiFinalN : apiFinalF;
    const apiOptTotal = currentPriceOption === 'SUPPLY' ? apiTotalS : currentPriceOption === 'NORMAL' ? apiTotalN : apiTotalF;
    const calcDisplayFinal = currentPriceOption === 'SUPPLY' ? calcTotalRent : currentPriceOption === 'NORMAL' ? calcTotalRent + calcTotalUtil : calcFinal;
    const calcDisplayTotal = calcDisplayFinal + deposit;

      // ── [E] 앱 표시 금액 (딥링크 진입 후 CDP WebSocket으로 파싱)
    let appDisplayFinal = null, appDisplayTotal = null;
    let appRent = null, appUtil = null, appClean = null, appSvc = null;
    try {
      const adb2        = FIREBASE_CONFIG.ADB_PATH;
      const guestDev    = process.env.ADB_GUEST_DEVICE;
      const prefix2     = guestDev ? `-s ${guestDev}` : '';
      const pkgName     = ANDROID_PACKAGES[envConf.envKey];

      // 딥링크로 숙소 상세 진입
      await adbForceStop(pkgName, guestDev).catch(() => {});
      await wait(800);
      const guestsTotal = adultCount + childCount + infantCount;
      const deepLink = `live1month://accommodations/${accommodationId}??view-category-id=1&specific-check-in-date=${fmtDate(ci)}&specific-check-out-date=${fmtDate(co)}&adult-count=${adultCount}&child-count=${childCount}&infant-count=${infantCount}&pet-count=${petCount}&guests-count=${guestsTotal}`;
      await new Promise((resolve, reject) => {
        exec(`${adb2} ${prefix2} shell "am start -n ${pkgName}/com.live1month.live1month.MainActivity -a android.intent.action.VIEW -d '${deepLink}'"`,
          (err) => err ? reject(err) : resolve());
      });
      await wait(4000);

      // 계약 조건 확인 버튼 tap (최대 5회 재시도)
      const adbTmp = FIREBASE_CONFIG.ADB_PATH;
      let contractBtn2 = null;
      for (let attempt = 1; attempt <= 5; attempt++) {
        const dumpTmp = await getUiDump(adbTmp, prefix2);
        contractBtn2 = parseBoundsCenter(dumpTmp,
          /(<node[^>]*text="계약 조건 확인"[^>]*>)/,
          /(<node[^>]*content-desc="계약 조건 확인[^"]*"[^>]*>)/
        );
        if (contractBtn2) break;
        console.log(`[금액확인] 계약 조건 확인 버튼 대기 중... (${attempt}/5)`);
        await wait(2000);
      }
      if (contractBtn2) {
        console.log(`[금액확인] 계약 조건 확인 버튼 tap: (${contractBtn2.x}, ${contractBtn2.y})`);
        await new Promise((resolve) => {
          exec(`${adbTmp} ${prefix2} shell input tap ${contractBtn2.x} ${contractBtn2.y}`, () => resolve());
        });
        await wait(5000); // 계약 요청하기 화면 로딩 대기
      } else {
        console.log('[금액확인] 계약 조건 확인 버튼 못찾음 — 앱 표시 금액 파싱 스킵');
      }

      // CDP WebSocket으로 요금상세 읽기
      const dtSocket = await new Promise((resolve) => {
        exec(`${adb2} ${prefix2} shell cat /proc/net/unix`, (err, stdout) => {
          const match = stdout?.match(/@(webview_devtools_remote_\d+)/);
          resolve(match ? match[1] : null);
        });
      });

      console.log(`[금액확인] devtools 소켓: ${dtSocket}`);
      if (dtSocket) {
        await new Promise((resolve) => {
          exec(`${adb2} ${prefix2} forward tcp:9224 localabstract:${dtSocket}`, () => resolve());
        });
        await wait(800);

        const pagesRes2 = await fetch('http://localhost:9224/json').catch(() => null);
        console.log('[금액확인] CDP 페이지 응답:', pagesRes2?.status);
        if (pagesRes2?.ok) {
          const pages2 = await pagesRes2.json().catch(() => []);
          console.log('[금액확인] CDP 페이지 수:', pages2.length, pages2.map(p => p.url?.substring(0, 50)));
          for (const pg of pages2) {
            try {
              const WebSocket = require('ws');
              const pageText = await new Promise((resolve) => {
                const ws = new WebSocket(pg.webSocketDebuggerUrl);
                const timer = setTimeout(() => { ws.close(); resolve(''); }, 8000);
                ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.body.innerText' } })));
                ws.on('message', (raw) => {
                  const msg = JSON.parse(raw);
                  if (msg.id === 1) { clearTimeout(timer); ws.close(); resolve(msg.result?.result?.value || ''); }
                });
                ws.on('error', () => { clearTimeout(timer); resolve(''); });
              });

              console.log('[금액확인] 페이지 텍스트:', pageText.substring(0, 500));
              if (pageText.includes('임대료') || pageText.includes('서비스 이용료')) {
                const lines = pageText.split('\n').map(l => l.trim()).filter(Boolean);
                for (let i = 0; i < lines.length; i++) {
                  // 각 항목 다음 줄에 금액
                  const parseNextAmt = (idx) => {
                    for (let j = idx + 1; j < Math.min(idx + 3, lines.length); j++) {
                      const m = lines[j].match(/^([\d,]+)원$/);
                      if (m) return parseInt(m[1].replace(/,/g, ''));
                    }
                    return null;
                  };
                  if (lines[i] === '임대료') {
                    // 디버그: 임대료 주변 라인 출력
                    console.log('[금액확인] 임대료 주변:', JSON.stringify(lines.slice(i, i+5)));
                    // 추가인원비 포함된 경우: "추가 인원비 X원이 포함된 금액입니다." 다음 줄이 실제 금액
                    let skipLines = 0;
                    if (i + 1 < lines.length && lines[i+1].includes('추가 인원비')) skipLines = 1;
                    const v = parseNextAmt(i + skipLines); if (v) appRent = v;
                  }
                  if (lines[i] === '공과금')        { const v = parseNextAmt(i); if (v) appUtil  = v; }
                  if (lines[i] === '청소비')        { const v = parseNextAmt(i); if (v) appClean = v; }
                  if (lines[i] === '서비스 이용료')  { const v = parseNextAmt(i); if (v) appSvc   = v; }
                  if (lines[i] === '실 이용 금액' || lines[i] === '실이용금액') {
                    const v = parseNextAmt(i); if (v) appDisplayFinal = v;
                  }
                  if (lines[i].includes('총 결제 요금')) {
                    const v = parseNextAmt(i); if (v) appDisplayTotal = v;
                  }
                }
                console.log(`[금액확인] 앱 표시 — 임대료: ${appRent}, 공과금: ${appUtil}, 청소비: ${appClean}, 서비스: ${appSvc}, 실이용: ${appDisplayFinal}, 총결제: ${appDisplayTotal}`);
                break;
              }
            } catch (e2) { console.log('[금액확인] CDP 페이지 파싱 실패:', e2.message); }
          }
        }
        exec(`${adb2} ${prefix2} forward --remove tcp:9224`, () => {});
      }
      await adbForceStop(pkgName, guestDev).catch(() => {});
    } catch (e) { console.log('[금액확인] 앱 화면 파싱 실패:', e.message); }

    // ── [F] 비교
    const ck = (a, b) => (a !== null && b !== null && Math.abs(a - b) <= 100) ? '✅' : (a === null ? '➖' : '❌');
    const rentOk    = ck(apiSupply, calcTotalRent);
    const utilOk    = ck(apiUtil, calcTotalUtil);
    const cleanOk   = ck(apiClean, calcTotalClean);
    const svcROk    = ck(apiSvcRent, calcSvcR);
    const svcOOk    = ck(apiSvcOther, calcSvcO);
    const depositOk = ck(apiDeposit, deposit);
    const finalOk   = ck(apiOptFinal, calcDisplayFinal);
    const appFinalOk = appDisplayFinal !== null ? ck(appDisplayFinal, apiOptFinal) : '➖';
    const appTotalOk = appDisplayTotal !== null ? ck(appDisplayTotal, apiOptTotal) : '➖';
    const appRentOk  = appRent  !== null ? ck(appRent,  apiSupply) : '➖';
    const appUtilOk  = appUtil  !== null ? ck(appUtil,  apiUtil)   : '➖';
    const appCleanOk = appClean !== null ? ck(appClean, apiClean)  : '➖';
    const appSvcOk   = appSvc   !== null ? ck(appSvc,   apiSvcTot) : '➖';
    const allApiCalcOk = [rentOk, utilOk, cleanOk, svcROk, svcOOk, depositOk, finalOk].every(s => s === '✅');
    const allOk = allApiCalcOk && appFinalOk !== '❌' && appTotalOk !== '❌';

    // ── [G] 메시지 구성
    const gRatePct  = Math.round(gRate * 1000) / 10;
    const hRatePct  = Math.round(hRate * 1000) / 10;

    let regSection = `🏠 *숙소 등록값*\n`;
    regSection += `• 예약: ${fmtDate(ci)} ~ ${fmtDate(co)} (${nights}박)\n`;
    regSection += `• 박당 임대료: ${won(dayPrice)}   |  공과금/박: ${won(utilFee)}   |  청소비: ${won(cleanFee)}\n`;
    regSection += `• 보증금: ${won(deposit)}   |  추가인원비: ${extraCharge > 0 ? won(extraCharge) : '없음'}\n`;
    if (petCleanFee > 0) regSection += `• 반려동물 청소비: ${won(petCleanFee)}\n`;
    regSection += `• 수수료율: 게스트 ${gRatePct}%(임대) ${gRatePct}%(기타) / 호스트 ${hRatePct}%`;
    discountRates.forEach(d => {
      const sd = d.start_date, ed = d.end_date;
      regSection += `\n• 기간할인: ${sd.year}.${String(sd.month).padStart(2,'0')}.${String(sd.date).padStart(2,'0')} ~ ${ed.year}.${String(ed.month).padStart(2,'0')}.${String(ed.date).padStart(2,'0')} (${Math.round(d.discount_rate * 100)}%)`;
    });
    periodPrices.forEach((p, i) => {
      const sd = p.start_date, ed = p.end_date;
      regSection += `\n• 성수기 ${i+1}: ${sd.year}.${String(sd.month).padStart(2,'0')}.${String(sd.date).padStart(2,'0')} ~ ${ed.year}.${String(ed.month).padStart(2,'0')}.${String(ed.date).padStart(2,'0')} / ${won(p.price.amount)}`;
    });

    let appSection = `📱 *앱 표시 금액*\n`;
    appSection += `• FINAL:  ${won(apiFinalF)}\n`;
    appSection += `• NORMAL: ${won(apiFinalN)}\n`;
    appSection += `• SUPPLY: ${won(apiFinalS)}\n`;
    appSection += `• 임대료: ${appRent !== null ? won(appRent) : won(apiSupply)}\n`;
    appSection += `• 공과금: ${appUtil !== null ? won(appUtil) : won(apiUtil)}\n`;
    appSection += `• 청소비: ${appClean !== null ? won(appClean) : won(apiClean)}\n`;
    appSection += `• 서비스 이용료: ${appSvc !== null ? won(appSvc) : won(apiSvcTot)}\n`;
    appSection += `• 보증금: ${won(apiDeposit)}\n`;
    appSection += `• 실 이용 금액: ${won(apiOptFinal)}\n`;
    appSection += `• 총 결제 요금: ${won(apiOptTotal)}`;

    let apiSection = `📡 *API 계산값 (${currentPriceOption})*\n`;
    apiSection += `• 임대료: ${won(apiSupply)}\n`;
    apiSection += `• 공과금: ${won(apiUtil)}\n`;
    apiSection += `• 청소비: ${won(apiClean)}\n`;
    apiSection += `• 서비스수수료: ${won(apiSvcTot)}  (임대 ${won(apiSvcRent)} + 기타 ${won(apiSvcOther)})\n`;
    apiSection += `• 보증금: ${won(apiDeposit)}\n`;
    apiSection += `• 실이용금액: ${won(apiOptFinal)}\n`;
    apiSection += `• 총결제: ${won(apiOptTotal)}`;

    let calcSection = `🧮 *계산기 계산값*\n`;
    calcSection += `• 임대료: ${won(calcTotalRent)}\n`;
    calcSection += `• 공과금: ${won(calcTotalUtil)}\n`;
    calcSection += `• 청소비: ${won(calcTotalClean)}\n`;
    calcSection += `• 서비스수수료: ${won(calcSvcTot)}\n`;
    calcSection += `• 보증금: ${won(deposit)}\n`;
    calcSection += `• 실이용금액: ${won(calcDisplayFinal)}\n`;
    calcSection += `• 총결제: ${won(calcDisplayTotal)}`;

    // 검증 결과 테이블
    const pad = (s, n) => String(s).padEnd(n);
    const ckStr = (v) => v === '✅' ? '일치' : v === '➖' ? '-' : '불일치';
    let table = '```\n';
    table += `${pad('항목', 14)} ${pad('앱', 6)} ${pad('API', 6)} ${pad('계산기', 6)}\n`;
    table += `${"─".repeat(38)}\n`;
    table += `${pad('임대료', 14)} ${pad('일치', 6)} ${rentOk   === '✅' ? '일치' : '불일치'}  ${rentOk   === '✅' ? '일치' : '불일치'}\n`;
    table += `${pad('공과금', 14)} ${pad(ckStr(appUtilOk), 6)} ${ckStr(utilOk)}  ${ckStr(utilOk)}\n`;
    table += `${pad('청소비', 14)} ${pad(ckStr(appCleanOk), 6)} ${ckStr(cleanOk)}  ${ckStr(cleanOk)}\n`;
    table += `${pad('서비스수수료', 14)} ${pad(appFinalOk === '✅' ? '일치' : '-', 6)} ${svcROk   === '✅' ? '일치' : '불일치'}  ${svcROk   === '✅' ? '일치' : '불일치'}\n`;
    table += `${pad('보증금', 14)} ${pad(appTotalOk === '✅' ? '일치' : '-', 6)} ${depositOk=== '✅' ? '일치' : '불일치'}  ${depositOk=== '✅' ? '일치' : '불일치'}\n`;
    table += `${pad('실이용금액', 14)} ${pad(appFinalOk === '✅' ? '일치' : appFinalOk === '➖' ? '-' : '불일치', 6)} ${finalOk  === '✅' ? '일치' : '불일치'}  ${finalOk  === '✅' ? '일치' : '불일치'}\n`;
    table += `${pad('총결제', 14)} ${pad(appTotalOk === '✅' ? '일치' : appTotalOk === '➖' ? '-' : '불일치', 6)} ${finalOk  === '✅' ? '일치' : '불일치'}  ${finalOk  === '✅' ? '일치' : '불일치'}\n`;
    table += '```';

    let msg = `${allOk ? '✅' : '❌'} *가격 검증 ${allOk ? '완료' : '불일치'} — ${nights}박 / 숙소 ID ${accommodationId} / ${currentPriceOption}*\n`;
    msg += `━━━━━━━━━━━━━━━━━━━\n`;
    msg += `${regSection}\n`;
    msg += `━━━━━━━━━━━━━━━━━━━\n`;
    msg += `${appSection}\n`;
    msg += `━━━━━━━━━━━━━━━━━━━\n`;
    msg += `${apiSection}\n`;
    msg += `━━━━━━━━━━━━━━━━━━━\n`;
    msg += `${calcSection}\n`;
    msg += `━━━━━━━━━━━━━━━━━━━\n`;
    msg += `검증 결과\n${table}`;

    await app.client.chat.postMessage({ channel: message.channel, thread_ts: loadingMsg.ts, text: msg, mrkdwn: true });
    await reply(`${allOk ? '✅' : '❌'} 금액조회 확인 완료! (숙소 ID: ${accommodationId}, ${nights}박)`);

  } catch (err) {
    console.error('[금액확인 오류]', err.message);
    await reply(`❌ 금액확인 실패\n오류: ${err.message}`);
  }
});

// ============================================================
// 메시지 감지: "!stg/dev/prod 일괄금액확인" + xlsx 파일 첨부
// ============================================================
app.message(/^!(stg|dev|prod)\s+일괄금액확인$/i, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const envAlias = context.matches[1].toLowerCase();
  const envConf  = ENV_CONFIG[envAlias];
  if (!envConf) return say({ text: `❌ 지원하지 않는 환경이에요: ${envAlias}`, thread_ts: message.ts });

  const xlsxFile = message.files?.find(f => f.name?.endsWith('.xlsx') || f.mimetype?.includes('spreadsheet'));
  if (!xlsxFile) return say({ text: '❌ xlsx 파일을 첨부해주세요.\n예) `!stg 일괄금액확인` + 엑셀 파일 첨부', thread_ts: message.ts });

  const loadingMsg = await say({ text: `📋 시나리오 파일 파싱 중...`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });

  try {
    const fileRes     = await app.client.files.info({ file: xlsxFile.id });
    const downloadUrl = fileRes.file?.url_private_download || fileRes.file?.url_private;
    if (!downloadUrl) throw new Error('파일 다운로드 URL을 가져올 수 없어요');

    const fileBuffer = await fetch(downloadUrl, {
      headers: { 'Authorization': `Bearer ${process.env.SLACK_BOT_TOKEN}` },
    }).then(r => r.arrayBuffer());

    const XLSX = require('xlsx');
    const wb   = XLSX.read(Buffer.from(fileBuffer), { type: 'buffer' });
    const ws   = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });

    const scenarios = [];
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row[0] || !row[1]) continue;
      scenarios.push({
        accId:  String(row[0]).trim(),
        nights: parseInt(row[1]) || 6,
        adult:  parseInt(row[2]) || 1,
        child:  parseInt(row[3]) || 0,
        infant: parseInt(row[4]) || 0,
        label:  row[5] ? String(row[5]).trim() : `${row[1]}박`,
      });
    }
    if (scenarios.length === 0) throw new Error('시나리오 데이터가 없어요');

    await reply(`📋 시나리오 ${scenarios.length}건 확인. 순서대로 검증 중...\n예상 소요시간: 약 ${Math.ceil(scenarios.length * 0.5)}분`);

    const API_BASE = envConf.apiBase;
    const fmtDate  = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const passList = [], failList = [];

    for (let i = 0; i < scenarios.length; i++) {
      const s = scenarios[i];
      console.log(`[일괄금액확인] ${i+1}/${scenarios.length} — 숙소 ${s.accId} / ${s.label}`);

      try {
        const accRes  = await fetch(`${API_BASE}/v2/accommodations/${s.accId}`);
        if (!accRes.ok) throw new Error(`숙소 조회 실패: ${accRes.status}`);
        const accBody = (await accRes.json()).body;

        const sections   = accBody.price_information?.price_sections || [];
        const daySection = sections.find(sec => s.nights >= sec.start_day && (sec.end_day == null || s.nights <= sec.end_day)) || sections[sections.length - 1];
        const dayPrice   = daySection?.day_price?.amount || accBody.price_information?.default_price?.amount || 0;
        const basePax    = accBody.price_information?.base_pax ?? accBody.price_information?.standard_number_of_people ?? 1;
        const extraCharge = accBody.price_information?.extra_person_charge?.amount || 0;
        const utilFee    = accBody.utility_fee_information?.utility_fee_include ? 0 : (accBody.utility_fee_information?.utility_fee?.amount || 0);
        const cleanFee   = accBody.cleaning_fee_information?.cleaning_fee_include ? 0 : (accBody.cleaning_fee_information?.cleaning_fee?.amount || 0);
        const deposit    = accBody.security_deposit_information?.security_deposit?.amount || 0;
        const gRate      = accBody.guest_service_fee_rate || 0;
        const hRate      = accBody.host_service_fee_rate  || 0;

        const ci = new Date(); ci.setDate(ci.getDate() + 7);
        const co = new Date(ci); co.setDate(co.getDate() + s.nights);
        const priceRes = await fetch(`${API_BASE}/v1/accommodations/${s.accId}/prices/calculate/range`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ start_date: fmtDate(ci), end_date: fmtDate(co),
            currency: 'KRW', adult_count: s.adult, child_count: s.child, infant_count: s.infant, price_option: 'FINAL' }),
        });
        if (!priceRes.ok) throw new Error(`가격 계산 API 실패: ${priceRes.status}`);
        const ps = (await priceRes.json()).body?.priceSummary;

        const apiRent = ps?.supply_price?.amount || 0;
        const apiUtil = ps?.utility_fee_information?.utility_fee?.amount || 0;
        const apiClean = ps?.cleaning_fee_information?.total_cleaning_fee?.amount || 0;
        const apiSvc  = ps?.guest_service_fee_detail?.total_guest_service_fee?.amount || 0;
        const apiFinal = ps?.final_price?.amount || 0;
        const apiTotal = ps?.total_price?.amount || 0;

        const calc = calcCore({ nights: s.nights, adultCount: s.adult, childCount: s.child,
          dayPrice, basePax, extraCharge, utilFee, cleanFee, deposit, gRate, hRate });

        const tol  = 100;
        const ck   = (a, b) => Math.abs(a - b) <= tol;
        const allOk = ck(apiRent, calc.totalRent) && ck(apiUtil, calc.totalUtil) &&
                      ck(apiClean, calc.totalClean) && ck(apiSvc, calc.svcTotal) &&
                      ck(apiFinal, calc.guestNodep) && ck(apiTotal, calc.guestTotal);

        const row = { ...s, allOk, apiRent, apiUtil, apiClean, apiSvc, apiFinal, apiTotal,
          calcRent: calc.totalRent, calcUtil: calc.totalUtil, calcClean: calc.totalClean,
          calcSvc: calc.svcTotal, calcFinal: calc.guestNodep, calcTotal: calc.guestTotal };

        if (allOk) passList.push(row); else failList.push(row);

      } catch (err) {
        console.error(`[일괄금액확인] 오류 — 숙소 ${s.accId}:`, err.message);
        failList.push({ ...s, allOk: false, error: err.message });
      }

      if ((i + 1) % 10 === 0) {
        await reply(`🔄 진행 중... ${i+1}/${scenarios.length}건 (✅ ${passList.length} / ❌ ${failList.length})`);
      }
    }

    const allOk = failList.length === 0;
    let summary = `${allOk ? '✅' : '❌'} *일괄금액확인 완료 — ${envAlias.toUpperCase()} / ${scenarios.length}건*\n`;
    summary += `━━━━━━━━━━━━━━━━━━━\n`;
    summary += `✅ 통과: ${passList.length}건  /  ❌ 불일치: ${failList.length}건\n`;
    if (failList.length > 0) {
      summary += `━━━━━━━━━━━━━━━━━━━\n⚠️ *불일치 상세*\n`;
      failList.slice(0, 10).forEach(r => {
        if (r.error) { summary += `• 숙소 ${r.accId} / ${r.label}: 오류 — ${r.error}\n`; }
        else {
          const items = [];
          if (Math.abs(r.apiRent  - r.calcRent)  > 100) items.push(`임대료 API ${won(r.apiRent)} vs 계산기 ${won(r.calcRent)}`);
          if (Math.abs(r.apiSvc   - r.calcSvc)   > 100) items.push(`서비스료 API ${won(r.apiSvc)} vs 계산기 ${won(r.calcSvc)}`);
          if (Math.abs(r.apiFinal - r.calcFinal) > 100) items.push(`실이용금액 API ${won(r.apiFinal)} vs 계산기 ${won(r.calcFinal)}`);
          summary += `• 숙소 ${r.accId} / ${r.label}: ${items.join(', ')}\n`;
        }
      });
      if (failList.length > 10) summary += `... 외 ${failList.length - 10}건\n`;
    }

    await app.client.chat.postMessage({ channel: message.channel, thread_ts: loadingMsg.ts, text: summary, mrkdwn: true });
    await reply(`${allOk ? '✅' : '❌'} 일괄금액확인 완료! (${scenarios.length}건)`);

  } catch (err) {
    console.error('[일괄금액확인 오류]', err.message);
    await reply(`❌ 일괄금액확인 실패\n오류: ${err.message}`);
  }
});

// ============================================================
// Dev API 헬퍼 (날짜 변경 / 승인용)
// ============================================================
const DEV_API_BASE = 'https://dev-1-api-gateway.liveanywhere.me';

let _devTokenCache = {};

function parseJwtExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
    return payload.exp ? payload.exp * 1000 : 0;
  } catch { return 0; }
}

async function refreshDevToken(slackUserId) {
  const username = process.env.GUEST_EMAIL;
  const password = process.env.GUEST_PASSWORD;
  if (!username || !password) throw new Error('GUEST_EMAIL 또는 GUEST_PASSWORD가 env.txt에 없어요.');

  console.log(`[DevAuth] 토큰 재발급 중... (${username})`);
  const res = await fetch(`${DEV_API_BASE}/v2/sign-in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`로그인 실패: ${res.status}`);

  const setCookie   = res.headers.get('set-cookie') || '';
  const atokenMatch = setCookie.match(/atoken=([^;]+)/);
  if (!atokenMatch) throw new Error('Set-Cookie에서 atoken을 찾을 수 없어요.');

  const atoken = atokenMatch[1];
  _devTokenCache[slackUserId] = { token: atoken, expiry: parseJwtExpiry(atoken) };
  console.log(`[DevAuth] atoken 발급 완료. 만료: ${new Date(_devTokenCache[slackUserId].expiry).toLocaleString('ko-KR')}`);
  return atoken;
}

async function getDevAccessToken(slackUserId) {
  const cached = _devTokenCache[slackUserId];
  if (cached && Date.now() < cached.expiry - 60000) return cached.token;
  console.log(`[DevAuth] 토큰 만료 또는 없음 → 자동 재발급`);
  return await refreshDevToken(slackUserId);
}

async function devApiHeaders(slackUserId) {
  const token = await getDevAccessToken(slackUserId);
  return { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Accept': 'application/json' };
}

function parseDateToYMD(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') {
    const y = raw.year ?? raw.Year, m = raw.month ?? raw.Month, d = raw.date ?? raw.day ?? raw.Date ?? raw.Day;
    if (y && m && d) return { year: y, month: m, date: d };
    return null;
  }
  if (typeof raw === 'string') {
    const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return { year: parseInt(m[1]), month: parseInt(m[2]), date: parseInt(m[3]) };
  }
  return null;
}

function ymdToStr({ year, month, date }) {
  return `${year}-${String(month).padStart(2,'0')}-${String(date).padStart(2,'0')}`;
}

function dateToYMD(d) {
  return { year: d.getFullYear(), month: d.getMonth() + 1, date: d.getDate() };
}

async function fetchContractDates(contractId, slackUserId) {
  const url = `${DEV_API_BASE}/v1/reservations/${contractId}`;
  console.log(`[체크인변경] GET ${url}`);
  const res = await fetch(url, { headers: await devApiHeaders(slackUserId) });
  if (!res.ok) throw new Error(`계약 조회 실패: ${res.status} - ${await res.text()}`);
  const data = await res.json();
  console.log('[체크인변경] 계약 조회 응답:', JSON.stringify(data.body?.start_date), JSON.stringify(data.body?.end_date));

  const contract = data.body ?? data;
  const checkIn  = parseDateToYMD(contract.start_date ?? contract.check_in ?? null);
  const checkOut = parseDateToYMD(contract.end_date   ?? contract.check_out ?? null);
  if (!checkIn) throw new Error(`체크인 날짜 필드를 찾을 수 없어요. 계약 키: ${Object.keys(contract).join(', ')}`);
  return { checkIn, checkOut, raw: data };
}

async function rescheduleReservation(reservationId, startDate, endDate, slackUserId) {
  const url  = `${DEV_API_BASE}/v1/reservations/${reservationId}/unusually-reschedule`;
  const body = JSON.stringify({ start_date: startDate, end_date: endDate });
  console.log(`[체크인변경] POST ${url}`, body);
  const res = await fetch(url, { method: 'POST', headers: await devApiHeaders(slackUserId), body });
  const resText = await res.text();
  console.log(`[체크인변경] 응답 ${res.status}:`, resText);
  if (!res.ok) throw new Error(`일정 변경 실패: ${res.status} - ${resText}`);
  return { status: res.status };
}

async function devRescheduleCommand(contractId, calcFn, { message, say }, logTag) {
  console.log(`[${logTag}] 계약ID: ${contractId} by ${message.user}`);
  const loadingMsg = await say({ text: `🔍 계약 \`${contractId}\` 조회 중...`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });

  try {
    const { checkIn, checkOut } = await fetchContractDates(contractId, message.user);
    const checkInStr  = ymdToStr(checkIn);
    const checkOutStr = checkOut ? ymdToStr(checkOut) : null;
    if (!checkOut) throw new Error('체크아웃 날짜를 조회할 수 없어요.');

    const { newCheckIn, newCheckOut, desc } = calcFn(checkIn, checkOut);
    await reply(
      `📋 계약 \`${contractId}\` 조회 완료\n` +
      `• 현재 체크인: \`${checkInStr}\`\n• 현재 체크아웃: \`${checkOutStr}\`\n\n${desc}\n⏳ 변경 요청 중...`
    );

    const result = await rescheduleReservation(contractId, newCheckIn, newCheckOut, message.user);
    await reply(
      `✅ 날짜 변경 완료!\n• 계약 ID: \`${contractId}\`\n` +
      `• 변경 전 체크인: \`${checkInStr}\`  →  변경 후: \`${ymdToStr(newCheckIn)}\`\n` +
      `• 변경 전 체크아웃: \`${checkOutStr}\`  →  변경 후: \`${ymdToStr(newCheckOut)}\`\n` +
      `• 응답 코드: \`${result.status}\``
    );
  } catch (err) {
    console.error(`[${logTag} 오류]`, err.message);
    await reply(`❌ 날짜 변경 실패\n오류: ${err.message}`);
  }
}

// ============================================================
// !dev 체크인 날짜 변경 [계약ID] — 체크인 오늘 -4일 (리뷰 가능)
// ============================================================
app.message(/^!dev\s+체크인\s+날짜\s+변경\s+(\d+)$/i, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;
  const contractId = context.matches[1].trim();
  await devRescheduleCommand(contractId, (checkIn, checkOut) => {
    const d = new Date(); d.setDate(d.getDate() - 4);
    const newCheckIn = dateToYMD(d);
    return {
      newCheckIn, newCheckOut: checkOut,
      desc: `📅 새 체크인: \`${ymdToStr(newCheckIn)}\` (오늘 -4일, 입주 4일 차)\n📅 체크아웃: \`${ymdToStr(checkOut)}\` (유지)\n💡 리뷰 작성 *가능* 케이스`,
    };
  }, { message, say }, '체크인변경');
});

// ============================================================
// !dev 체크인 체크아웃 날짜 두 달 전으로 변경 [계약ID] — 리뷰 불가
// ============================================================
app.message(/^!dev\s+체크인\s+체크아웃\s+날짜\s+두\s*달\s*전으로\s+변경\s+(\d+)$/i, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;
  const contractId = context.matches[1].trim();
  await devRescheduleCommand(contractId, (checkIn, checkOut) => {
    const shiftBack2M = ({ year, month, date }) => {
      let y = year, m = month - 2;
      if (m <= 0) { m += 12; y -= 1; }
      return { year: y, month: m, date };
    };
    const newCheckIn = shiftBack2M(checkIn), newCheckOut = shiftBack2M(checkOut);
    return {
      newCheckIn, newCheckOut,
      desc: `📅 새 체크인: \`${ymdToStr(newCheckIn)}\` (2개월 전)\n📅 새 체크아웃: \`${ymdToStr(newCheckOut)}\` (2개월 전)\n💡 리뷰 작성 *불가* 케이스 (퇴실 후 한 달 초과)`,
    };
  }, { message, say }, '두달전변경');
});

// ============================================================
// !dev 체크인 체크아웃 날짜 두 달 앞으로 변경 [계약ID] — 날짜 원복
// ============================================================
app.message(/^!dev\s+체크인\s+체크아웃\s+날짜\s+두\s*달\s*앞으로\s+변경\s+(\d+)$/i, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;
  const contractId = context.matches[1].trim();
  await devRescheduleCommand(contractId, (checkIn, checkOut) => {
    const shiftFwd2M = ({ year, month, date }) => {
      let y = year, m = month + 2;
      if (m > 12) { m -= 12; y += 1; }
      return { year: y, month: m, date };
    };
    const newCheckIn = shiftFwd2M(checkIn), newCheckOut = shiftFwd2M(checkOut);
    return {
      newCheckIn, newCheckOut,
      desc: `📅 새 체크인: \`${ymdToStr(newCheckIn)}\` (2개월 후)\n📅 새 체크아웃: \`${ymdToStr(newCheckOut)}\` (2개월 후)\n💡 날짜 원복 케이스`,
    };
  }, { message, say }, '두달후변경');
});

// ============================================================
// 매니저 토큰 캐시
// ============================================================
let _managerToken  = null;
let _managerExpiry = 0;

async function getManagerToken() {
  if (_managerToken && Date.now() < _managerExpiry - 60000) return _managerToken;
  const username = process.env.MANAGER_EMAIL    || 'livetest@liveanywhere.me';
  const password = process.env.MANAGER_PASSWORD || 'flqm12!@';
  console.log(`[ManagerAuth] 토큰 재발급 중... (${username})`);
  const res = await fetch(`${DEV_API_BASE}/v2/sign-in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`매니저 로그인 실패: ${res.status}`);
  const setCookie   = res.headers.get('set-cookie') || '';
  const atokenMatch = setCookie.match(/atoken=([^;]+)/);
  if (!atokenMatch) throw new Error('매니저 atoken을 찾을 수 없어요.');
  _managerToken  = atokenMatch[1];
  _managerExpiry = parseJwtExpiry(_managerToken);
  console.log(`[ManagerAuth] 토큰 발급 완료. 만료: ${new Date(_managerExpiry).toLocaleString('ko-KR')}`);
  return _managerToken;
}

// ============================================================
// !dev 무통장 법인 승인 [계약ID]
// ============================================================
app.message(/^!dev\s+무통장\s+법인\s+승인\s+(\d+)$/i, async ({ message, say, context }) => {
  if (message.subtype === 'bot_message' || message.bot_id) return;

  const contractId = context.matches[1].trim();
  console.log(`[무통장법인승인] 계약ID: ${contractId} by ${message.user}`);

  const loadingMsg = await say({ text: `⏳ 계약 \`${contractId}\` 승인 처리 중...`, thread_ts: message.ts });
  const reply = (text) => app.client.chat.update({ channel: message.channel, ts: loadingMsg.ts, text });

  try {
    const token   = await getManagerToken();
    const headers = { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Accept': 'application/json' };

    // 현재 상태 조회
    const checkRes  = await fetch(`${DEV_API_BASE}/v1/reservations/${contractId}`, { headers });
    const checkData = await checkRes.json();
    const status           = checkData.body?.status;
    const settlementStatus = checkData.body?.settlement?.settlement_status;
    console.log(`[무통장법인승인] 현재 상태: ${status}, 정산 상태: ${settlementStatus}`);

    if (status === 'CONFIRMED') return reply(`ℹ️ 계약 \`${contractId}\` 는 이미 확정된 예약건입니다.`);
    if (status === 'CANCELED_AFTER_CONFIRMED' || status === 'CANCELLED' || status === 'CANCELED')
      return reply(`❌ 계약 \`${contractId}\` 는 취소된 예약건입니다. 승인할 수 없어요.`);
    if (settlementStatus === 'REQUESTED')
      return reply(`⚠️ 계약 \`${contractId}\` 는 호스트 승인 대기 중입니다. 호스트가 먼저 승인해야 매니저가 확정할 수 있어요.`);
    if (settlementStatus !== 'WAIT_PAYMENT')
      return reply(`⚠️ 계약 \`${contractId}\` 정산 상태: \`${settlementStatus}\`. 승인 가능한 상태가 아니에요.`);

    const url = `${DEV_API_BASE}/v2/reservations/${contractId}/confirm`;
    console.log(`[무통장법인승인] POST ${url}`);
    const res = await fetch(url, { method: 'POST', headers });
    const resText = await res.text();
    console.log(`[무통장법인승인] 응답 ${res.status}:`, resText);
    if (!res.ok) throw new Error(`승인 실패: ${res.status} - ${resText}`);

    await reply(`✅ 계약 \`${contractId}\` 승인 완료!\n• 응답 코드: \`${res.status}\``);

  } catch (err) {
    console.error('[무통장법인승인 오류]', err.message);
    await reply(`❌ 승인 실패\n오류: ${err.message}`);
  }
});

// ============================================================
// 봇 시작
// ============================================================
(async () => {
  await app.start();
  console.log('=========================================');
  console.log('  LiveAnywhere 이슈봇 실행 중 🐛');
  console.log(`  프로젝트: ${CONFIG.JIRA_PROJECT_KEY}`);
  console.log(`  명령어:   !이슈등록 [버그 제목]`);
  console.log('');
  console.log('  Firebase 빌드 설치 🚀');
  console.log('  명령어:   !빌드설치 android staging');
  console.log('            !빌드설치 android dev');
  console.log('            !빌드설치 android prod');
  console.log('  자연어:   Firebase 최신 android staging 빌드 설치해줘');
  console.log('');
  console.log('  금액 검증 💰');
  console.log('  명령어:   !stg [N박] [성인N] [어린이N] 금액확인 [숙소ID]');
  console.log('            !stg 일괄금액확인 (xlsx 첨부)');
  console.log('');
  console.log('  Dev 날짜 조작 🗓️');
  console.log('  명령어:   !dev 체크인 날짜 변경 [계약ID]');
  console.log('            !dev 체크인 체크아웃 날짜 두 달 전으로 변경 [계약ID]');
  console.log('            !dev 체크인 체크아웃 날짜 두 달 앞으로 변경 [계약ID]');
  console.log('');
  console.log('  Dev 승인 ✅');
  console.log('  명령어:   !dev 무통장 법인 승인 [계약ID]');
  console.log('=========================================');
})();
