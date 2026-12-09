import type { Json } from "../db_types.ts";
import type {
  ButtonMessage,
  Contact,
  InteractiveMessage,
  Location,
  NfmReplyData,
  Order,
  UnsupportedMessage,
  WhatsAppReferral,
} from "./whatsapp_webhook_message_types.ts";
import type { Template } from "./whatsapp_template_types.ts";
import type { InstagramReferral } from "./instagram_webhook_payload_types.ts";
import type { OutgoingInteractiveObject } from "./whatsapp_endpoint_types.ts";

//===================================
// Agent Protocol Types
//===================================

// Lifecycle state of a task. Retained for historical rows; current handlers set
// only task.id.
export type TaskState =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "canceled"
  | "failed"
  | "unknown";

// The same message can be a task request and a task response.
// A user message is a task request. The message produced by an agent is a task response.
// Then, for example, another agent might react to that message, creating a new task request.
// The message is now a task response and a task request.
export type TaskInfo = {
  task?: {
    id: string;
    status?: TaskState;
    session_id?: string;
  };
};

export type ToolInfo = {
  tool?:
    & ToolEventInfo
    & (LocalToolInfo | GoogleToolInfo | OpenAIToolInfo | AnthropicToolInfo);
};

export type ToolEventInfo =
  | { use_id: string; event: "use" }
  | { use_id: string; event: "result"; is_error?: boolean };

type LocalSimpleToolInfo = {
  provider: "local";
  type: "function" | "custom";
  name: string;
};

type LocalSpecialToolInfo = {
  provider: "local";
  type: "mcp" | "sql" | "http";
  label: string;
  name: string;
};

export type LocalToolInfo = LocalSimpleToolInfo | LocalSpecialToolInfo;

type GoogleToolInfo = {
  provider: "google";
  type: "google_search" | "code_execution" | "url_context";
};

type OpenAIToolInfo = {
  provider: "openai";
  type:
    | "mcp"
    | "web_search_preview"
    | "file_search"
    | "image_generation"
    | "code_interpreter"
    | "computer_use_preview";
};

type AnthropicToolInfo = {
  provider: "anthropic";
  type:
    | "mcp"
    | "bash"
    | "code_execution"
    | "computer"
    | "str_replace_based_edit_tool"
    | "web_search";
};

// Text based

export type TextPart = {
  type: "text";
  kind: "text" | "reaction" | "caption" | "transcription" | "description";
  text: string;
  /**
   * WhatsApp only (kind `text`): when true, ask the Cloud API to render a
   * link preview for the first http(s) URL in `text`. Omitted/false = no
   * preview (URL stays clickable).
   * https://developers.facebook.com/docs/whatsapp/cloud-api/messages/text-messages
   */
  preview_url?: boolean;
  artifacts?: Part[];
};

// File based

export const MediaTypes = [
  "audio",
  "image",
  "video",
  "document",
  "sticker",
  "file", // Instagram native attachment type (e.g. pdf)
  "media", // Instagram generic media attachment
  // Instagram story attachments carry a real, downloadable CDN url, so they are
  // modeled as files (downloaded/persisted) while keeping their native kind.
  // Shared posts/reels (ig_post/ig_reel/reel) are NOT here: their url is a web
  // permalink, not media, so they are modeled as a `share` data part instead.
  "story",
  "ig_story",
  "story_mention",
  "story_reply", // synthetic: the story a user replied to (reply_to.story)
] as const;

/**
 * Represents a file, such as an image, video, or document.
 * WhatsApp allows media messages to include an accompanying text caption.
 * For now, this caption is embedded directly within the `text` attribute of the `FilePart`.
 * A more structured approach, leveraging the `Parts` type, would involve separate
 * `FilePart` and `TextPart` components for such messages in the future.
 */
export type FilePart = {
  type: "file";
  kind: (typeof MediaTypes)[number];
  file: {
    mime_type: string;
    uri: string; // --> internal://media/organizations/${organization_id}/attachments/${file_hash}
    name?: string;
    size: number;
  };
  /** WhatsApp only: send/receive as a voice message (PTT bubble), not a generic audio file. */
  voice?: boolean;
  text?: string; // caption
  artifacts?: Part[];
};

// Data based

export type DataPart<Kind = "data", T = Json> = {
  type: "data";
  kind: Kind;
  data: T;
  text?: string;
  artifacts?: Part[];
};

type ContactsPart = DataPart<"contacts", Contact[]>;

type LocationPart = DataPart<"location", Location>;

type OrderPart = DataPart<"order", Order>;

type InteractivePart = DataPart<
  "interactive",
  InteractiveMessage["interactive"]
>;

type ButtonPart = DataPart<"button", ButtonMessage["button"]>;

export type FlowMessageData = {
  body: string;
  header?: string;
  footer?: string;
  flow_cta: string;
  flow_id?: string;
  flow_name?: string;
  flow_token?: string;
  flow_action?: "navigate" | "data_exchange";
  flow_action_payload?: {
    screen?: string;
    data?: Record<string, unknown>;
  };
  mode?: "draft" | "published";
};

type FlowPart = DataPart<"flow", FlowMessageData>;

/** Session buttons: quick replies or a single website link (WhatsApp `cta_url`). */
export type ReplyButton =
  | {
    type?: "reply";
    id: string;
    title: string;
  }
  | {
    type: "website";
    title: string;
    url: string;
  };

/** Media ref for interactive headers — public URL or WhatsApp media id. */
export type ButtonsMediaRef = { id: string } | { link: string };

/**
 * Button message header. String is text shorthand. Object form matches Meta
 * Cloud API interactive headers (text / image / video / document).
 */
export type ButtonsMessageHeader =
  | string
  | { type: "text"; text: string }
  | { type: "image"; image: ButtonsMediaRef }
  | { type: "video"; video: ButtonsMediaRef }
  | {
    type: "document";
    document: ButtonsMediaRef & { filename?: string };
  };

export type ButtonsMessageData = {
  body: string;
  header?: ButtonsMessageHeader;
  footer?: string;
  buttons: ReplyButton[];
};

type ButtonsPart = DataPart<"buttons", ButtonsMessageData>;

/**
 * Card header for interactive media carousels. Meta allows image or video only
 * (no text/document headers on cards).
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/interactive-media-carousel-messages/
 */
export type CarouselCardHeader =
  | { type: "image"; image: ButtonsMediaRef }
  | { type: "video"; video: ButtonsMediaRef };

export type CarouselCard = {
  header: CarouselCardHeader;
  /** Optional card body. Max 160 chars / 2 line breaks (Meta). */
  body?: string;
  /**
   * Per-card buttons. All cards must use the same button kind and count:
   * either one `website` button, or 1–3 `reply` buttons.
   */
  buttons: ReplyButton[];
};

/** Session interactive media carousel (`interactive.type: "carousel"`). */
export type CarouselMessageData = {
  body: string;
  /** 2–10 cards (Meta). */
  cards: CarouselCard[];
};

type CarouselPart = DataPart<"carousel", CarouselMessageData>;

type InteractiveOutgoingPart = DataPart<
  "interactive",
  OutgoingInteractiveObject
>;

type FlowReplyPart = DataPart<"flow-reply", NfmReplyData>;

type TemplatePart = DataPart<"template", Template>;

type MediaPlaceholderPart = DataPart<
  "media_placeholder",
  Record<PropertyKey, never>
>;

type UnsupportedPart = DataPart<
  "unsupported",
  UnsupportedMessage["unsupported"]
>;

// Synthetic content for messaging_referral events (no message attached).
type ReferralPart = DataPart<"referral", InstagramReferral>;

// Shared Instagram post/reel (attachment types ig_post, ig_reel, reel). Unlike
// real media, the attachment `payload.url` is a public instagram.com permalink
// (an HTML page, not a downloadable CDN file), so these are modeled as data — a
// link card — and skipped by media download. `data.type` keeps the original
// attachment type so consumers can label it (post vs reel); `url` is the
// permalink and `title` the shared item's caption when provided.
export type SharePart = DataPart<"share", {
  type: "ig_post" | "ig_reel" | "reel";
  url: string;
  title?: string;
}>;

// Multi-part messages

export type Part =
  | TextPart
  | DataPart
  | FilePart
  | SharePart;

// Parts type is not used yet. It is a proof of concept.
export type Parts = {
  type: "parts";
  kind: "parts";
  parts: Part[];
  artifacts?: Part[];
};

/**
 * WhatsApp Messages
 * Text (caption for media types)
 * Media (File)
 * Data
 *
 * Text and/or Media (up to two parts), or Data (one part)
 *
 * Excepting Reaction, Contacts and Location, all other types differ depending on the direction (incoming or outgoing)
 */

export type IncomingMessage =
  & {
    version: "1";
    re_message_id?: string; // replied, reacted or forwarded message id
    forwarded?: boolean;
    referred_product?: {
      catalog_id: string;
      product_retailer_id: string;
    };
    referral?: WhatsAppReferral | InstagramReferral;
  }
  & TaskInfo
  & (
    | TextPart
    | FilePart
    | ContactsPart
    | LocationPart
    | OrderPart
    | InteractivePart
    | ButtonPart
    | FlowReplyPart
    | MediaPlaceholderPart
    | UnsupportedPart
    | ReferralPart
    | SharePart
    | Parts
  );

export type InternalMessage =
  & {
    version: "1";
    re_message_id?: string; // replied, reacted or forwarded message id
    forwarded?: boolean;
  }
  & TaskInfo
  & ToolInfo
  & Part;

export type OutgoingMessage =
  & {
    version: "1";
    re_message_id?: string; // replied, reacted or forwarded message id
    forwarded?: boolean;
  }
  & TaskInfo
  & (
    | TextPart
    | FilePart
    | ContactsPart
    | LocationPart
    | TemplatePart
    | FlowPart
    | ButtonsPart
    | CarouselPart
    | InteractiveOutgoingPart
  );
