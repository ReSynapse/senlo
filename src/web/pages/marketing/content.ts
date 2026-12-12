export const hero = {
  title: "Mail that reads like a conversation.",
  body: "Business mail, your calendar and your AI assistant in one calm place. Your assistant can draft. Only you press send.",
  primary: { label: "Join the beta", href: "/sign-up" },
  secondary: { label: "Sign in", href: "/sign-in" },
  note: "A friends and family beta. Sign up with a friends code.",
};
// The hero's example thread. Sample people and times, not real mail.
export const sample = {
  subject: "Kickoff next week?",
  category: "Clients",
  person: { name: "Nina Okafor", initials: "NO", time: "09:12" },
  theirs: "Hi! Could we move the kickoff to Thursday at 2? Happy to come to your office.",
  draft: "Thursday at 2 works. I’ve added it to the calendar. See you then!",
  event: { title: "Kickoff with Nina", when: "Thu · 14:00–15:00" },
  captions: [
    "Nina wrote in.",
    "Your assistant is drafting a reply…",
    "It waits for you. Press Send.",
    "Sent by you.",
    "Sent by you. The event links back to this conversation.",
  ],
};
export const features = [
  {
    id: "categories",
    title: "Categories in your own words.",
    body: "Describe what belongs where: invoices, clients, updates, anything. New mail sorts itself, and you can move any message at any time.",
  },
  {
    id: "calendar",
    title: "Events remember where they came from.",
    body: "Turn an email into an event. The event opens its conversation, and the conversation shows its event.",
  },
  {
    id: "domain",
    title: "Your domain, your addresses.",
    body: "Verify your domain with one DNS record, then create the addresses you need on it.",
  },
];
export const assistant = {
  title: "Bring your own assistant.",
  body: "Connect an MCP client you trust. It can find mail, prepare drafts and add events, with only the permissions you approve. Sending always stays with a person.",
  allowed: ["Find and read mail", "Prepare drafts for review", "Add calendar events"],
  kept: "Send mail",
};
export const promises = [
  "No ads.",
  "We never sell your data.",
  "Your mail never trains AI models.",
];
export const closing = {
  title: "Nothing leaves until you say so.",
};
export const faq = [
  {
    question: "What does it cost?",
    answer:
      "Nothing during the friends and family beta. Any paid plan will be announced before it starts.",
  },
  {
    question: "Can I use my own domain?",
    answer:
      "Yes. Prove ownership with a DNS record, complete Cloudflare mail setup, then create your mailbox.",
  },
  {
    question: "Who can create an account?",
    answer: "Friends and family with a friends code. You choose your own address when you sign up.",
  },
  {
    question: "Can I connect ChatGPT?",
    answer:
      "Use the hosted HTTPS MCP URL as a custom connector and approve the requested permissions. Availability depends on your ChatGPT account and connector settings.",
  },
];
