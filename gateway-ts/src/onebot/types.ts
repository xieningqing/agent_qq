/** Minimal OneBot 11 event shapes. Only fields this gateway actually reads. */
export interface OneBotSender {
  user_id?: number | string;
  nickname?: string;
  card?: string;
}

export interface OneBotMessageSegment {
  type: string;
  data?: Record<string, unknown>;
}

/** One image reference, in the form NapCat reports it. */
export interface OneBotImageRef {
  url: string;
  file: string;
}

export interface OneBotEvent {
  post_type?: string;
  message_type?: "private" | "group";
  sub_type?: string;
  time?: number;
  self_id?: number | string;
  user_id?: number | string;
  group_id?: number | string;
  message_id?: number | string;
  raw_message?: string;
  message?: string | OneBotMessageSegment[];
  sender?: OneBotSender;
  [key: string]: unknown;
}

export interface OneBotActionResponse {
  status?: string;
  retcode?: number;
  data?: unknown;
  echo?: unknown;
}
