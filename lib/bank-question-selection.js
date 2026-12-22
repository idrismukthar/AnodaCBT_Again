const DIFFICULTIES = new Set(["Easy", "Medium", "Difficult"]);

function normalizeRuleCounts(input, label, allowedValues = null) {
  if (input === undefined || input === null || input === "") return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${label} must be an object mapping categories to question counts.`);
  }

  const counts = new Map();

  for (const [rawCategory, rawCount] of Object.entries(input)) {
    const category = String(rawCategory ?? "").trim();
    const count = Number(rawCount);
    if (!category || category.length > 120 || (allowedValues && !allowedValues.has(category))) {
      throw new Error(`${label} contains an invalid category.`);
    }
    if (!Number.isSafeInteger(count) || count < 0 || count > 500) {
      throw new Error(`${label} counts must be whole numbers from 0 to 500.`);
    }
    if (counts.has(category)) {
      throw new Error(`${label} contains a duplicate category.`);
    }
    if (count > 0) counts.set(category, count);
  }

  return Object.fromEntries(counts);
}

function normalizeBankQuestionRules(questionCount, topicQuotas, difficultyRules) {
  if (!Number.isSafeInteger(questionCount) || questionCount < 1 || questionCount > 500) {
    throw new Error("Question count must be between 1 and 500.");
  }
  const topics = normalizeRuleCounts(topicQuotas, "Topic quotas");
  const difficulties = normalizeRuleCounts(difficultyRules, "Difficulty rules", DIFFICULTIES);
  if (Object.values(topics).reduce((sum, count) => sum + count, 0) > questionCount) {
    throw new Error("The topic quota total cannot exceed the paper question count.");
  }
  if (Object.values(difficulties).reduce((sum, count) => sum + count, 0) > questionCount) {
    throw new Error("The difficulty rule total cannot exceed the paper question count.");
  }
  return { topicQuotas: topics, difficultyRules: difficulties };
}

function maxFlow(graph, source, sink) {
  let flow = 0;
  while (true) {
    const parent = Array(graph.length).fill(null);
    const queue = [source];
    parent[source] = { node: -1, edge: -1 };

    for (let cursor = 0; cursor < queue.length && parent[sink] === null; cursor++) {
      const node = queue[cursor];
      for (let index = 0; index < graph[node].length; index++) {
        const edge = graph[node][index];
        if (edge.capacity > 0 && parent[edge.to] === null) {
          parent[edge.to] = { node, edge: index };
          queue.push(edge.to);
          if (edge.to === sink) break;
        }
      }
    }
    if (parent[sink] === null) return flow;

    let increment = Number.MAX_SAFE_INTEGER;
    for (let node = sink; node !== source; node = parent[node].node) {
      increment = Math.min(increment, graph[parent[node].node][parent[node].edge].capacity);
    }
    for (let node = sink; node !== source; node = parent[node].node) {
      const { node: previous, edge: edgeIndex } = parent[node];
      const edge = graph[previous][edgeIndex];
      edge.capacity -= increment;
      graph[node][edge.reverse].capacity += increment;
    }
    flow += increment;
  }
}

function pickConstrainedQuestions(candidates, questionCount, topicQuotas, difficultyRules, shuffle) {
  const eligible = candidates.filter((question) =>
    question.status === "approved" &&
    typeof question.text === "string" &&
    Array.isArray(question.options) &&
    question.options.length === 4 &&
    question.options.every((option) => typeof option === "string" && option.trim()) &&
    Number.isSafeInteger(question.correct) &&
    question.correct >= 0 &&
    question.correct < 4
  );
  const { topicQuotas: topics, difficultyRules: difficulties } =
    normalizeBankQuestionRules(questionCount, topicQuotas, difficultyRules);
  if (eligible.length < questionCount) {
    throw new Error(`The bank has ${eligible.length} eligible questions but ${questionCount} are required.`);
  }

  const topicCategories = [...new Set(eligible.map((question) =>
    String(question.topic || "").trim()
  ))];
  const difficultyCategories = [...new Set(eligible.map((question) =>
    String(question.difficulty || "Medium").trim()
  ))];
  for (const category of Object.keys(topics)) {
    if (!topicCategories.includes(category)) {
      throw new Error(`The bank does not contain approved questions for the required topic "${category}".`);
    }
  }
  for (const category of Object.keys(difficulties)) {
    if (!difficultyCategories.includes(category)) {
      throw new Error(`The bank does not contain approved questions at the required difficulty "${category}".`);
    }
  }

  const source = 0;
  const sink = 1;
  const topicStart = 2;
  const difficultyStart = topicStart + topicCategories.length;
  const superSource = difficultyStart + difficultyCategories.length;
  const superSink = superSource + 1;
  const graph = Array.from({ length: superSink + 1 }, () => []);
  const demand = Array(graph.length).fill(0);
  const cellEdges = new Map();
  const topicIndex = new Map(topicCategories.map((topic, index) => [topic, topicStart + index]));
  const difficultyIndex = new Map(
    difficultyCategories.map((difficulty, index) => [difficulty, difficultyStart + index])
  );
  const byCell = new Map();
  const originalOrder = new Map(eligible.map((question, index) => [question, index]));

  const addEdge = (from, to, capacity) => {
    const forward = { to, capacity, reverse: graph[to].length };
    const reverse = { to: from, capacity: 0, reverse: graph[from].length };
    graph[from].push(forward);
    graph[to].push(reverse);
    return forward;
  };
  const addBoundedEdge = (from, to, lower, upper) => {
    const edge = addEdge(from, to, upper - lower);
    demand[from] -= lower;
    demand[to] += lower;
    return { edge, lower };
  };

  for (const question of eligible) {
    const topic = String(question.topic || "").trim();
    const difficulty = String(question.difficulty || "Medium").trim();
    const key = JSON.stringify([topic, difficulty]);
    if (!byCell.has(key)) byCell.set(key, []);
    byCell.get(key).push(question);
  }

  topicCategories.forEach((topic) => {
    const categoryCapacity = eligible.filter((question) =>
      String(question.topic || "").trim() === topic
    ).length;
    const required = topics[topic] || 0;
    if (required > categoryCapacity) {
      throw new Error(`Topic quota for "${topic}" exceeds its approved question count.`);
    }
    addBoundedEdge(source, topicIndex.get(topic), required, topics[topic] === undefined
      ? categoryCapacity
      : required);
  });

  for (const [key, questions] of byCell) {
    const [topic, difficulty] = JSON.parse(key);
    const edge = addBoundedEdge(topicIndex.get(topic), difficultyIndex.get(difficulty), 0, questions.length);
    cellEdges.set(key, edge);
  }

  difficultyCategories.forEach((difficulty) => {
    const categoryCapacity = eligible.filter((question) =>
      String(question.difficulty || "Medium").trim() === difficulty
    ).length;
    const required = difficulties[difficulty] || 0;
    if (required > categoryCapacity) {
      throw new Error(`Difficulty rule for "${difficulty}" exceeds its approved question count.`);
    }
    addBoundedEdge(
      difficultyIndex.get(difficulty),
      sink,
      required,
      difficulties[difficulty] === undefined ? categoryCapacity : required
    );
  });
  addBoundedEdge(sink, source, questionCount, questionCount);

  let requiredFlow = 0;
  for (let node = 0; node < superSource; node++) {
    if (demand[node] > 0) {
      addEdge(superSource, node, demand[node]);
      requiredFlow += demand[node];
    } else if (demand[node] < 0) {
      addEdge(node, superSink, -demand[node]);
    }
  }
  if (maxFlow(graph, superSource, superSink) !== requiredFlow) {
    throw new Error("The topic quotas and difficulty rules cannot both be satisfied with approved questions.");
  }

  const selected = [];
  for (const [key, { edge, lower }] of cellEdges) {
    const count = lower + (graph[edge.to][edge.reverse].capacity);
    const available = shuffle(byCell.get(key));
    selected.push(...available.slice(0, count));
  }
  if (selected.length !== questionCount) {
    throw new Error("The question bank rules did not produce the configured number of questions.");
  }
  selected.sort((first, second) => originalOrder.get(first) - originalOrder.get(second));
  return shuffle(selected);
}

module.exports = {
  normalizeBankQuestionRules,
  pickConstrainedQuestions,
};
