function simpleAI(input) {
  const text = input.toLowerCase();
  if (text.includes("hello") || text.includes("hi")) {
    return "Hello! How can I help you today?";
  } else if (text.includes("how are you")) {
    return "I'm just a cheerful AI running on your iPhone!";
  } else if (text.includes("time")) {
    return "Current time: " + new Date().toLocaleTimeString();
  }
  return "That's interesting! Tell me more.";
}

console.log(simpleAI("Hello AI!"));
console.log(simpleAI("How are you?"));
