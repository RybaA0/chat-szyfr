import { customAlphabet, nanoid } from "nanoid";

/** 21-znakowy identyfikator (pasuje do CHAR(21) w schemacie). */
export const newId = (): string => nanoid(21);

const codeAlphabet = customAlphabet("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 10);
/** 10-znakowy kod zaproszenia (bez mylących znaków). */
export const newInviteCode = (): string => codeAlphabet();
