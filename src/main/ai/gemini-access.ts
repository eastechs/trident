// Shared by the model list, chat route and renderer. Google's model list
// can advertise Flash-Lite even to accounts without prior Gemini 2.5 usage.
export const LEGACY_FLASH_LITE = "gemini-2.5-flash-lite";
export const CURRENT_FLASH_LITE = "gemini-3.5-flash-lite";

export function isFlashLiteAccessError(model: string, message: string) {
  return (
    model === LEGACY_FLASH_LITE &&
    /no longer available to new users|requires prior Gemini 2\.5 (?:model )?usage/i.test(
      message,
    )
  );
}
