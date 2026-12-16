// How a speaker is named wherever a transcript is shown: the name the person
// gave, "Me" for the person who recorded, or "Speaker N" for a diarized label.
export function speakerName(speaker: {
  display_name: string | null;
  raw_label: string;
  role: string;
}): string {
  if (speaker.display_name) return speaker.display_name;
  if (speaker.role === "self") return "Me";
  const numbered = /^speaker_(\d+)$/.exec(speaker.raw_label);
  return numbered ? `Speaker ${numbered[1]}` : speaker.raw_label;
}
