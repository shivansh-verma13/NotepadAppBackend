// A stand-in model for Ask cases. It never leaves this process.
export function fakeModel(testCase, sent = []) {
  return {
    async call({ system, text }) {
      sent.push({ system, text });
      if (system.startsWith("List up to 10")) return JSON.stringify({ words: testCase.related ?? [] });
      if (testCase.raw !== undefined) return testCase.raw;
      const reply = testCase.reply ?? { answers: [] };
      if (!reply.answers) return JSON.stringify(reply);
      const { lines } = JSON.parse(text);
      const idOf = part => {
        const found = lines.find(line => line.line.includes(part));
        if (!found) throw new Error(`${testCase.id}: the line with "${part}" was not sent`);
        return found.id;
      };
      return JSON.stringify({ answers: reply.answers.map(answer => ({
        text: answer.text, lines: [...(answer.cite ?? []).map(idOf), ...(answer.ids ?? [])],
      })) });
    },
  };
}

export const caseNotes = testCase => testCase.notes.map((note, index) => ({
  _id: String(index + 1).padStart(24, "0"), revision: 0, ...note,
}));
