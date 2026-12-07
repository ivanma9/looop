import { CreateTurnBody } from "@looop/shared";

/** The longest message the server accepts; read from the shared contract so the two cannot drift apart. */
export const MAX_MESSAGE_LENGTH = CreateTurnBody.shape.text.maxLength ?? 2000;
