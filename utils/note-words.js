export function normalize(text) {
  // Plain English needs none of the steps below, and they are most of the work.
  if (typeof text === "string" && /^[\x00-\x7f]*$/.test(text)) return text.toLowerCase();
  return String(text).normalize("NFKC").toLowerCase()
    .replace(/[०-९]/g, digit => String(digit.charCodeAt(0) - 0x0966))
    // Nukta and chandrabindu are often left out when typing Hindi.
    .normalize("NFD").replace(/\u093c/g, "").normalize("NFC")
    .replace(/\u0901/g, "\u0902")
    .replace(/[’‘]/g, "'");
}

// Common words in English, Hindi and Hindi written in English letters.
const stopWords = new Set(`a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its
may me might my of on or our she should that the their them then there these they this those to was we were what when where which
who whom why will with would you your yes no not never none nothing about any much many please tell give say said
aa aap aapka aur bhi ek hai hain ho hoga hogi hota hoti hu hum ka kab kahan kaha kaisa kaise kar karna karni ke ki kis kisko kitna
kitne kitni ko koi kya kyon kyun liye mein mera mere meri mujhe na nahi nahin par pe se tha thi tum wala wali wo woh yaar yeh ye
और का की के को में से पर है हैं था थी थे हो होगा होगी क्या कब कहाँ कहां कहा कैसे कैसा कौन कितना कितने कितनी किस मेरा मेरी मेरे मुझे यह वह ये वो एक भी ही तो न नहीं नही मत लिए कि जो आप हम`
  .split(/\s+/).map(normalize));

export function stem(word) {
  if (/^[a-z]+$/.test(word)) {
    if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
    if (word.length > 4 && /(?:ch|sh|ss|x|z)es$/.test(word)) word = word.slice(0, -2);
    else if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) word = word.slice(0, -1);
    if (word.length > 5 && word.endsWith("ing")) word = word.slice(0, -3);
    else if (word.length > 4 && word.endsWith("ed")) word = word.slice(0, -2);
    return word.length > 3 && word.endsWith("e") ? word.slice(0, -1) : word;
  }
  return word.replace(/(?:ियों|ियां)$/u, "ी").replace(/(?<=..)(?:ओं|एं|ों|ें|ीं)$/u, "");
}

export function mainWords(text) {
  const found = normalize(text).replace(/n't\b/g, " ").replace(/'s\b/g, "").match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return found.filter(word => !stopWords.has(word) && (word.length > 1 || /\p{N}/u.test(word))).map(stem);
}

/*
 * Everything below only widens the search for lines. The answer checker never uses it, so "You paid"
 * is still not backed by a note that says "Pay", and "dog" not by one that says "puppy".
 */

// Forms that dropping an ending cannot join.
const irregular = `begin began begun|bend bent|bite bit bitten|blow blew blown|break broke broken|bring brought|build built|burn burnt|buy bought
catch caught|choose chose chosen|come came|cost costing|cut cutting|deal dealt|dig dug|do did done|draw drew drawn|dream dreamt|drink drank drunk
drive drove driven|eat ate eaten|fall fell fallen|feed fed|feel felt|fight fought|find found|fly flew flown flight|forget forgot forgotten|freeze froze frozen
get got gotten|give gave given|go went gone|grow grew grown|hang hung|hear heard|hide hid hidden|hold held|keep kept|know knew known|lay laid|lead led
learn learnt|leave left|lend lent|lie lay lain|light lit|lose lost|make made|mean meant|meet met|pay paid|read reading|ride rode ridden|ring rang rung
rise rose risen|run ran|see saw seen|seek sought|sell sold|send sent|sew sewn|shake shook shaken|shoot shot|show shown|sing sang sung|sit sat|sleep slept
speak spoke spoken|spend spent|spill spilt|stand stood|steal stole stolen|stick stuck|sweep swept|swim swam swum|take took taken|teach taught
tear tore torn|tell told|think thought|throw threw thrown|understand understood|wake woke woken|wear wore worn|win won|write wrote written
child children|foot feet|knife knives|leaf leaves|man men|mouse mice|person people|tooth teeth|wife wives|woman women`;

// Everyday words people swap when they ask. A free first try, before a model is asked for more.
// "pet > dog cat" joins pet with each of the others, but not dog with cat.
const everyday = `dog puppy pup doggy kutta कुत्ता|cat kitten kitty billi बिल्ली|pet > dog cat puppy kitten
mother mom mum mummy amma maa mata माँ|father dad daddy papa appa baba pita पापा|parent > mother father mom dad
grandmother grandma granny nani dadi ammamma|grandfather grandpa granddad nana dada thatha|brother bhai भाई|sister didi behen बहन
son beta boy kid child|daughter beti girl kid child|baby infant newborn born birth|husband spouse partner|wife spouse partner|friend buddy dost
wedding marriage marry shaadi शादी|engagement engage ring|birthday bday janamdin|party celebration function|gift present
home house ghar घर|flat apartment house|rent lease tenant landlord kiraya किराया|move shift relocate|furniture > sofa table chair bed
electricity power bijli बिजली|water pani पानी|gas lpg cylinder|bill payment invoice|leak drip|sink tap basin plumber|plumber plumbing pipe tap
fridge refrigerator|geyser heater boiler|tv television|repair fix mend|clean wash|key chabi चाबी lock|code pin password passcode combination
wifi internet router broadband|phone mobile cell handset|number digit|laptop computer pc macbook|email mail|photo picture image
car gaadi gadi गाड़ी|vehicle > car bike scooter|bike motorcycle scooter scooty|tyre tire wheel|petrol fuel diesel|driving licence license|insurance policy premium
train railway rail|flight airline|bus coach|ticket booking reservation|hotel resort hostel stay|trip travel journey vacation holiday visit|bag luggage suitcase
passport visa|document paper paperwork file certificate|form application|sign signature agree
doctor physician dr clinic|dentist dental tooth teeth|heart cardiologist cardiac|skin dermatologist|eye optician vision|glasses spectacles specs lens|hospital clinic
medicine medication tablet pill dawai दवाई दवा drug|vaccine vaccination vaccinate immunise immunize immunisation shot jab injection|vet veterinary
sugar glucose diabetes|fever temperature|pain ache hurt injury injure|allergy allergic|surgery operation operate|test exam report
job work employment|boss manager supervisor|resign quit resignation notice|promote promotion|salary pay income earn ctc wage|interview hire hiring
meeting call discussion|client customer|colleague coworker teammate|deadline due|office workplace
money cash paise paisa पैसे rupee|price cost rate fee charge|spend pay cost|loan debt emi borrow|instalment installment emi|owe lend borrow|save saving deposit|refund return
buy purchase order|sell sale|tax itr gst|bank account|school college class|fee tuition|teacher tutor sir coach trainer|course class lesson
study learn padhai|exam test|book novel|movie film cinema|song music|game match
food khana खाना meal|breakfast nashta|dinner supper|lunch meal|restaurant cafe eatery|cake dessert sweet mithai|milk doodh दूध|vegetable sabzi सब्जी
gym workout exercise fitness|run race marathon|walk stroll|swim pool
start begin commence|finish complete end|stop quit end|cancel drop|change replace swap switch|renew extend renewal|submit send file|book reserve
collect pick|lose misplace|find locate|choose pick select|meet see|decide choose|bring fetch|plant tree sapling seed|flower > plant rose orchid|garden > plant balcony
clothes dress kapde|shoe sneaker trainer footwear|colour color shade|shop store dukaan dukan दुकान|address location place|date day tareekh तारीख|time samay समय
adopt bring|receive get|remember recall|idea thought|warranty guarantee|police fir|lawyer advocate legal`;


function index(list) {
  const all = new Map();
  const join = (word, others) => all.set(word, [...new Set([...(all.get(word) ?? []), ...others])]);
  for (const group of list.split(/[|\n]/)) {
    const [first, sign, ...rest] = group.trim().split(/\s+/).map(word => stem(normalize(word)));
    if (sign === ">") {
      join(first, rest);
      for (const word of rest) join(word, [first]);
    } else for (const word of [first, sign, ...rest]) join(word, [first, sign, ...rest]);
  }
  return all;
}

const irregularForms = index(irregular);
const everydayWords = index(everyday);

/** Every way a main word may be written in a note, itself first: pay and paid, stop and "stopp", try and "tri". */
export function formsOf(word) {
  const forms = [word, ...(irregularForms.get(word) ?? [])];
  for (const form of [...forms]) {
    if (!/^[a-z]{3,}$/.test(form)) continue;
    // stem() leaves "stopp" from "stopped" and "tri" from "tried".
    if (/([bdgklmnprt])\1$/.test(form)) forms.push(form.slice(0, -1));
    else if (/[aeiou][bdglmnprt]$/.test(form)) forms.push(form + form.at(-1));
    if (form.endsWith("y")) forms.push(`${form.slice(0, -1)}i`);
    else if (form.endsWith("i")) forms.push(`${form.slice(0, -1)}y`);
  }
  return [...new Set(forms)];
}

/** Everyday words with about the same meaning, without the word itself. */
export function similarWords(word) {
  const own = new Set(formsOf(word));
  return [...new Set([...own].flatMap(form => everydayWords.get(form) ?? []))].filter(other => !own.has(other));
}

// Words that say little about which note is meant, so a note without them is still a good match.
const vagueWords = new Set(mainWords(`get got go make take put have happen use want need know think remember find show new old last first next latest
day date time today thing something someone anyone name number kind type way also just so um uh okay hey`));
export const isVague = word => vagueWords.has(word) || formsOf(word).some(form => vagueWords.has(form));
