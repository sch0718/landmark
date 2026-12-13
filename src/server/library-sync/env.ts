import type { MeetDb } from '../meet/db';
export type SyncEnv = {
  DB?: MeetDb;
  IP_HASH_SALT?: string;
  LIBRARY_SYNC?: string;
  /** 'off'면 서버 백업 쓰기를 막는다(읽기·지우기는 됨) */
  AUTO_BACKUP?: string;
  /** 'off'면 AI 연결 토큰 경로와 새 발급을 막는다(목록·철회·받은함 읽기·지우기·짧은 링크 지우기는 됨) */
  AGENT_API?: string;
  /** 'off'면 에이전트 edit·undo를 막는다(읽기·앱 기록 조회·되돌리기는 됨). 값이 없으면 켜짐. */
  AGENT_EDIT?: string;
  SHARE_SHORT?: string;
  FIREBASE_PROJECT_ID?: string;
  ALLOWED_EMAILS?: string;
  ALLOWED_ACCOUNTS?: string;
  ADMIN_ACCOUNTS?: string;
  KAKAO_CLIENT_ID?: string;
  KAKAO_CLIENT_SECRET?: string;
  NAVER_CLIENT_ID?: string;
  NAVER_CLIENT_SECRET?: string;
  SYNC_REDIRECT_URIS?: string;
  SYNC_DEV_FAKE_SOCIAL?: string;
};
export type SyncContext = {
  request: Request;
  env: SyncEnv;
  waitUntil(p: Promise<unknown>): void;
  params: Record<string, string | string[]>;
};
