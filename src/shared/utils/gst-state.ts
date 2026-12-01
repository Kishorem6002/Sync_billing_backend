/**
 * GST state codes and names (GSTN state code list). Used to cross-check the state name an app
 * sends against its state_code, so an inconsistent address is rejected instead of being taxed as
 * the wrong supply type. The code stays authoritative for place of supply.
 */
export const GST_STATE_NAMES: Readonly<Record<string, string>> = {
  "01": "Jammu and Kashmir",
  "02": "Himachal Pradesh",
  "03": "Punjab",
  "04": "Chandigarh",
  "05": "Uttarakhand",
  "06": "Haryana",
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "10": "Bihar",
  "11": "Sikkim",
  "12": "Arunachal Pradesh",
  "13": "Nagaland",
  "14": "Manipur",
  "15": "Mizoram",
  "16": "Tripura",
  "17": "Meghalaya",
  "18": "Assam",
  "19": "West Bengal",
  "20": "Jharkhand",
  "21": "Odisha",
  "22": "Chhattisgarh",
  "23": "Madhya Pradesh",
  "24": "Gujarat",
  "25": "Daman and Diu",
  "26": "Dadra and Nagar Haveli and Daman and Diu",
  "27": "Maharashtra",
  "28": "Andhra Pradesh (Before Division)",
  "29": "Karnataka",
  "30": "Goa",
  "31": "Lakshadweep",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "34": "Puducherry",
  "35": "Andaman and Nicobar Islands",
  "36": "Telangana",
  "37": "Andhra Pradesh",
  "38": "Ladakh",
  "97": "Other Territory",
};

/** Accepted alternative spellings and the ISO 3166-2:IN subdivision codes, per state code. */
const ALIASES: Readonly<Record<string, readonly string[]>> = {
  "01": ["jk", "jammu kashmir"],
  "02": ["hp"],
  "03": ["pb"],
  "04": ["ch"],
  "05": ["uk", "ut", "uttaranchal"],
  "06": ["hr"],
  "07": ["dl", "nct of delhi", "new delhi", "national capital territory of delhi"],
  "08": ["rj"],
  "09": ["up"],
  "10": ["br"],
  "11": ["sk"],
  "12": ["ar"],
  "13": ["nl"],
  "14": ["mn"],
  "15": ["mz"],
  "16": ["tr"],
  "17": ["ml"],
  "18": ["as"],
  "19": ["wb"],
  "20": ["jh"],
  "21": ["or", "od", "orissa"],
  "22": ["cg", "ct", "chattisgarh"],
  "23": ["mp"],
  "24": ["gj"],
  "25": ["dd"],
  "26": ["dh", "dn", "dnhdd", "dadra and nagar haveli"],
  "27": ["mh"],
  "28": ["andhra pradesh old", "andhra pradesh before division"],
  "29": ["ka"],
  "30": ["ga"],
  "31": ["ld"],
  "32": ["kl"],
  "33": ["tn"],
  "34": ["py", "pondicherry"],
  "35": ["an", "andaman and nicobar"],
  "36": ["tg", "ts"],
  "37": ["ap"],
  "38": ["la"],
  "97": ["other territory", "ot"],
};

/** Lower case, "&" as "and", punctuation and repeated spaces removed. */
export function normalizeStateName(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Lookup key: the normalized name without spaces, so "TamilNadu" matches "Tamil Nadu". */
const keyOf = (name: string) => normalizeStateName(name).replace(/ /g, "");

const NAME_TO_CODES = new Map<string, Set<string>>();
for (const [code, name] of Object.entries(GST_STATE_NAMES)) {
  for (const n of [name, ...(ALIASES[code] ?? [])]) {
    const key = keyOf(n);
    NAME_TO_CODES.set(key, (NAME_TO_CODES.get(key) ?? new Set()).add(code));
  }
}
// Before the 2014 division both 28 and 37 were "Andhra Pradesh"; either code matches the plain name.
NAME_TO_CODES.get(keyOf("Andhra Pradesh"))!.add("28");

export const isGstStateCode = (code: string | null | undefined): code is string => !!code && Object.hasOwn(GST_STATE_NAMES, code);

/**
 * Whether `name` names the state with GST code `code`. Unknown names do not match: an address
 * whose state cannot be identified is rejected rather than guessed.
 */
export function stateNameMatchesCode(name: string, code: string): boolean {
  return NAME_TO_CODES.get(keyOf(name))?.has(code) ?? false;
}
