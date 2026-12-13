// Standard Code 128 bar/space widths, carried over from Classic (#138).
// Each symbol occupies 11 modules except the 13-module stop symbol.
const PATTERNS = [
	'212222',
	'222122',
	'222221',
	'121223',
	'121322',
	'131222',
	'122213',
	'122312',
	'132212',
	'221213',
	'221312',
	'231212',
	'112232',
	'122132',
	'122231',
	'113222',
	'123122',
	'123221',
	'223211',
	'221132',
	'221231',
	'213212',
	'223112',
	'312131',
	'311222',
	'321122',
	'321221',
	'312212',
	'322112',
	'322211',
	'212123',
	'212321',
	'232121',
	'111323',
	'131123',
	'131321',
	'112313',
	'132113',
	'132311',
	'211313',
	'231113',
	'231311',
	'112133',
	'112331',
	'132131',
	'113123',
	'113321',
	'133121',
	'313121',
	'211331',
	'231131',
	'213113',
	'213311',
	'213131',
	'311123',
	'311321',
	'331121',
	'312113',
	'312311',
	'332111',
	'314111',
	'221411',
	'431111',
	'111224',
	'111422',
	'121124',
	'121421',
	'141122',
	'141221',
	'112214',
	'112412',
	'122114',
	'122411',
	'142112',
	'142211',
	'241211',
	'221114',
	'413111',
	'241112',
	'134111',
	'111242',
	'121142',
	'121241',
	'114212',
	'124112',
	'124211',
	'411212',
	'421112',
	'421211',
	'212141',
	'214121',
	'412121',
	'111143',
	'111341',
	'131141',
	'114113',
	'114311',
	'411113',
	'411311',
	'113141',
	'114131',
	'311141',
	'411131',
	'211412',
	'211214',
	'211232',
	'2331112'
];

const START_B = 104;
const STOP = 106;

/**
 * Encode printable ASCII as Code 128 B. Each returned module is one column
 * and true marks a dark bar. The caller supplies the quiet zones.
 * Empty or unsupported payloads return no modules.
 */
export function code128Bars(payload: string): boolean[] {
	if (payload.length === 0) return [];

	const symbols = [START_B];
	let checksum = START_B;
	for (let i = 0; i < payload.length; i++) {
		const code = payload.charCodeAt(i) - 0x20;
		// Reject the whole value so a missing character cannot change the printed identity.
		if (code < 0 || code > 94) return [];
		symbols.push(code);
		checksum = (checksum + code * (i + 1)) % 103;
	}
	symbols.push(checksum, STOP);

	const modules: boolean[] = [];
	for (const symbol of symbols) {
		let dark = true;
		for (const width of PATTERNS[symbol]) {
			const count = Number(width);
			for (let i = 0; i < count; i++) modules.push(dark);
			dark = !dark;
		}
	}
	return modules;
}
