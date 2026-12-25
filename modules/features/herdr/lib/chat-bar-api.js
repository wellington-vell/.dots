// Whether chat-bar is on screen: it says which agents need you, so alert-toast leaves that to it.
import { shared, setShared } from "herdr";

const KEY = "chat-bar.api", VERSION = 1;
export const chatBarShown = () => Boolean(shared(KEY));
export const chatBarAnnounced = () => shared(KEY)?.version === VERSION;
export const announceChatBar = () => setShared(KEY, { version: VERSION });
export const retireChatBar = () => setShared(KEY, null);
