function validateNewSetterConfiguration(questionsAvailable, questionsPerStudent, totalMark, maximumMark = 60) {
  if (!Number.isSafeInteger(questionsAvailable) || questionsAvailable < 1 || questionsAvailable > 500) {
    throw new Error("There must be between 1 and 500 valid questions.");
  }
  if (!Number.isSafeInteger(questionsPerStudent) ||
      questionsPerStudent < 1 ||
      questionsPerStudent > questionsAvailable) {
    throw new Error(`Questions per student must be between 1 and ${questionsAvailable}.`);
  }
  if (!Number.isFinite(totalMark) || totalMark <= 0 || totalMark > maximumMark) {
    throw new Error(`Total mark must be greater than 0 and no more than ${maximumMark}.`);
  }
  const totalCents = Math.round(totalMark * 100);
  if (totalCents % questionsPerStudent !== 0) {
    throw new Error(
      `${totalMark} marks cannot be divided exactly among ${questionsPerStudent} questions. ` +
      "Choose a compatible mark or question count."
    );
  }
  const marksPerQuestion = (totalCents / questionsPerStudent) / 100;
  return {
    questionsAvailable,
    questionsPerStudent,
    totalMark: totalCents / 100,
    marksPerQuestion,
  };
}

function remapShuffledOptions(options, correctIndex, shuffledIndexes) {
  if (!Array.isArray(options) || options.length !== 4 ||
      !Number.isSafeInteger(correctIndex) || correctIndex < 0 || correctIndex > 3 ||
      !Array.isArray(shuffledIndexes) || shuffledIndexes.length !== 4) {
    throw new Error("Invalid option remapping.");
  }
  const remappedOptions = shuffledIndexes.map((oldIndex) => options[oldIndex]);
  const remappedCorrect = shuffledIndexes.indexOf(correctIndex);
  if (remappedCorrect < 0) throw new Error("Correct answer could not be remapped.");
  return { options: remappedOptions, correct: remappedCorrect };
}

module.exports = {
  validateNewSetterConfiguration,
  remapShuffledOptions,
};
