import "server-only";

export interface Email {
  id: string;
  from: string;
  to: string[];
  subject: string;
  body: string;
  unread: boolean;
  at: Date;
}

export interface NewEmail {
  to: string[];
  subject: string;
  body: string;
  replyToId?: string;
}

/** Read-only mailbox access (hidden in production under D4 send-only Gmail). */
export interface EmailReadProvider {
  /** Newest first. */
  search(filter: {
    query?: string;
    unreadOnly?: boolean;
    limit: number;
  }): Promise<Email[]>;
  get(id: string): Promise<Email | undefined>;
}

/** Send-only mailbox access (wired behind D6 approvals in production). */
export interface EmailSendProvider {
  /** Optional pre-check before proposing an approval, so unconnected users get an immediate link. */
  checkConnected?(): Promise<void>;
  /** Sending twice with one ID must send one email. */
  send(writeId: string, email: NewEmail): Promise<void>;
}

/** Full mailbox (local/test fakes only). */
export interface EmailProvider extends EmailReadProvider, EmailSendProvider {}
