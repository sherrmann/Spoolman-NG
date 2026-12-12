/**
 * Display text for the swatch styles (#415 step 3): a style's translated name, falling back
 * to the name the style registry gives it, so a style added there without a translation
 * still shows something readable.
 */
import { messageGroup, type MessageModule } from './messageGroup';
import { SWATCH_STYLES } from '$lib/ng/swatch';

const styleMessage = messageGroup(
	import.meta.glob<MessageModule>('$lib/paraglide-ng/messages/filament_swatch_styles_*.js', { eager: true })
);

export function swatchStyleName(key: string): string {
	const style = SWATCH_STYLES.find((s) => s.key === key);
	return styleMessage(`filament_swatch_styles_${key}`) ?? style?.name ?? key;
}
