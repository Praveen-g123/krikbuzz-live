// Fictional squads for the simulator. Names are invented for the demo.
// Order matters: batters[] is the batting order, bowlers[] the bowling rotation.

export const SQUADS = {
  'Deccan Hawks': {
    batters: ['Arjun Rao', 'Vikram Naidu', 'Sameer Khan', 'Rahul Verma', 'Karthik Iyer', 'Tarun Reddy', 'Mohit Joshi', 'Nikhil Das', 'Rohan Mehta', 'Pranav Nair', 'Imran Sheikh'],
    bowlers: ['Rohan Mehta', 'Pranav Nair', 'Imran Sheikh', 'Nikhil Das', 'Mohit Joshi'],
    keeper: 'Karthik Iyer',
  },
  'Coastal Kings': {
    batters: ['Dev Malhotra', 'Aditya Menon', 'Yash Kulkarni', 'Siddharth Pillai', 'Harsh Vora', 'Kunal Bose', 'Ishaan Gill', 'Varun Chopra', 'Aman Tiwari', 'Rishi Kapoor', 'Zaid Ansari'],
    bowlers: ['Aman Tiwari', 'Rishi Kapoor', 'Zaid Ansari', 'Varun Chopra', 'Ishaan Gill'],
    keeper: 'Harsh Vora',
  },
  'Delhi Dynamos': {
    batters: ['Kabir Sethi', 'Neel Bhatt', 'Ayaan Saxena', 'Raghav Anand', 'Lakshay Ahuja', 'Dhruv Mittal', 'Sahil Bajaj', 'Tanmay Rawat', 'Gaurav Yadav', 'Parth Goyal', 'Faizan Qureshi'],
    bowlers: ['Gaurav Yadav', 'Parth Goyal', 'Faizan Qureshi', 'Tanmay Rawat', 'Sahil Bajaj'],
    keeper: 'Lakshay Ahuja',
  },
  'Kolkata Knights': {
    batters: ['Soham Dutta', 'Abhik Ghosh', 'Tirtha Sen', 'Rudra Mukherjee', 'Anik Chatterjee', 'Debu Roy', 'Joy Banerjee', 'Subho Paul', 'Ritam Saha', 'Arnab Mondal', 'Biplab Dey'],
    bowlers: ['Ritam Saha', 'Arnab Mondal', 'Biplab Dey', 'Subho Paul', 'Joy Banerjee'],
    keeper: 'Anik Chatterjee',
  },
};

export function getSquad(teamName) {
  if (SQUADS[teamName]) return SQUADS[teamName];
  // Unknown team (e.g. created by an admin): generate a generic squad.
  const tag = teamName.split(/\s+/).map((w) => w[0]).join('').toUpperCase().slice(0, 3) || 'T';
  const names = Array.from({ length: 11 }, (_, i) => `${tag} Player ${i + 1}`);
  return { batters: names, bowlers: names.slice(6), keeper: names[4] };
}
