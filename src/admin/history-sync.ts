import { config } from "../config.ts";
import { isNumberADisplay } from "../number-a.ts";

export async function requestHistory() {
  const channel = config.channels.human;
  if (!channel?.phoneNumberId || !channel.accessToken || channel.phoneNumberId === config.channels.agent?.phoneNumberId) {
    return { status: 409, error: "Check the Number A phone ID and access token." };
  }
  const url = config.graphUrl + "/" + channel.phoneNumberId;
  const headers = { Authorization: "Bearer " + channel.accessToken, "Content-Type": "application/json" };
  try {
    const phone = await fetch(url + "?fields=display_phone_number,is_on_biz_app", {
      headers, redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!phone.ok) return { status: 502, error: "Meta could not verify Number A. Check the access token and permissions." };
    const details = await phone.json();
    if (details.id !== channel.phoneNumberId || !isNumberADisplay(details.display_phone_number)) {
      return { status: 409, error: "Meta did not confirm the configured Number A identity." };
    }
    if (details.is_on_biz_app !== true) {
      return { status: 409, error: "Number A is not connected through WhatsApp Business App coexistence. Cloud API alone cannot import earlier chats." };
    }
    const response = await fetch(url + "/smb_app_data", {
      method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ messaging_product: "whatsapp", sync_type: "history" }),
    });
    if (!response.ok) return { status: 502, error: "Meta declined the request. Check history sharing, permissions and the one-time onboarding window." };
    if (!(await response.json()).request_id) throw new Error();
    return { status: 202, message: "Meta accepted the request. Chats will appear as history batches arrive." };
  } catch {
    return { status: 502, error: "No confirmation from Meta. Check WhatsApp Manager before retrying." };
  }
}
