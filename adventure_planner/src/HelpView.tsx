import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import './HelpView.css';

interface HelpTopic {
  id: string;
  emoji: string;
  title: string;
  intro: string;
  /** A short looping screen recording in public/help/ (name.mp4 + name.jpg poster). */
  clip?: string;
  /** Recorded at phone width, so shown narrower. */
  phone?: boolean;
  clipAlt?: string;
  clipNote?: string;
  steps: ReactNode[];
  tips?: ReactNode[];
}

const HELP_TOPICS: HelpTopic[] = [
  {
    id: 'trips',
    emoji: '🗺️',
    title: 'Your trips',
    intro: 'The Trips page shows every trip you own or that someone shared with you, grouped by when it happens.',
    clip: 'dashboard',
    clipAlt: 'Searching trips, switching to the map and back, and opening Past trips',
    clipNote: 'The map background is blank in this recording. In the app, pins sit on a real map.',
    steps: [
      <>Tap <b>New trip</b> to start one. Give it a name, then fill in the days on the trip page.</>,
      <><b>Coming up</b> lists dated trips that haven’t ended yet, soonest first. <b>Ideas</b> holds trips without dates, and dated trips that ended without being marked completed.</>,
      <><b>Past trips</b> is folded at the bottom. A trip moves there once it is marked completed and its last day has gone by.</>,
      <>Type in <b>Search trips, places, tags</b> to filter. The filter button opens ranges for days, miles and elevation gain, plus activity and debrief filters.</>,
      <>Use the <b>Cards / Map</b> switch at the top to see trips as pins at their first day’s location. Tap a pin to see the trip.</>,
    ],
    tips: [
      <>Each card shows a forecast for dated trips in the next couple of weeks, and the best start date this week for undated ones.</>,
      <>The link icon on a card copies the trip’s link.</>,
    ],
  },
  {
    id: 'trip-page',
    emoji: '🧭',
    title: 'The trip page',
    intro: 'Open a trip to plan it. The header holds the trip’s name, dates and people, and five tabs sit underneath.',
    clip: 'trip-page',
    clipAlt: 'Renaming a trip, adding a packer and opening the More menu',
    steps: [
      <>Tap the trip name to rename it. The arrow next to it switches to another trip.</>,
      <>Tap the round avatars, then <b>Add packer</b>, to add the people coming. Pick yourself under <b>Which one is you?</b> so your list opens first.</>,
      <>The tabs are <b>Itinerary</b>, <b>Weather</b>, <b>Map</b>, <b>Packing</b>, <b>Checklists</b> and <b>Debrief</b>.</>,
      <>The <b>⋯</b> menu has <b>Copy Trip</b>, <b>Save as Template</b>, <b>Download All Tabs</b> (a printable copy), <b>Reset Items</b> and <b>Delete Trip</b>.</>,
      <>Under the header, <b>Ask about this trip</b> answers questions about the plan, the weather and the gear. Tap the microphone to ask by voice.</>,
    ],
  },
  {
    id: 'itinerary',
    emoji: '📅',
    title: 'Itinerary',
    intro: 'Plan the trip one day at a time. The strip of days at the top picks which day the panel below shows.',
    clip: 'itinerary',
    clipAlt: 'Adding a day, typing a location and adding a hike with miles and gain',
    steps: [
      <>Set the date under <b>Starts</b> and add tags beside it. Days are dated from the start date.</>,
      <>Tap <b>+ Add day</b> at the end of the day strip. Drag a day to reorder it.</>,
      <>Tap a day, then <b>Edit day</b>. Enter its location as a place name, as coordinates like <i>40.1234, -105.1234</i>, or with <b>Pick on map</b>. The weather uses it.</>,
      <>Tap <b>+ Add activity</b> (Hike, Ski tour, Bike or your own) and enter miles, elevation gain and loss. The trip header adds them up.</>,
      <>Use the day description for the plan and the notes box for anything else, such as permits and water sources. Tap <b>Done</b> when finished.</>,
    ],
  },
  {
    id: 'weather',
    emoji: '☀️',
    title: 'Weather',
    intro: 'The Weather tab shows the forecast for each day at that day’s location, once the trip is within about two weeks.',
    clip: 'weather',
    clipAlt: 'Stepping through days on the Weather tab',
    steps: [
      <>Pick a day in the strip to see its high and low, wind, precipitation and snow.</>,
      <>Temperatures are shown at several elevations, so you can see what it will be like up high and at the trailhead.</>,
      <>Paste links to other forecasts (NWS, the avalanche center) under <b>Other forecasts</b>, one per line, and write what to watch for under <b>Notes</b>.</>,
    ],
    tips: [<>Trips further out than about 16 days show “No forecast yet” until they get closer.</>],
  },
  {
    id: 'map',
    emoji: '🗺',
    title: 'Map',
    intro: 'The Map tab shows a CalTopo map inside the trip.',
    steps: [
      <>In CalTopo, share your map and copy its link.</>,
      <>Paste it into <b>Caltopo Link</b> on the Map tab. The map appears below it for everyone on the trip.</>,
    ],
  },
  {
    id: 'packing',
    emoji: '🎒',
    title: 'Packing lists',
    intro: 'Each trip has packing lists such as Basic Gear, Clothes and Food. Every person has their own status for each item.',
    clip: 'packing',
    phone: true,
    clipAlt: 'Tapping statuses on packing rows, adding an item and opening an item’s details',
    steps: [
      <>Open <b>Packing</b>, then pick a list from the chips. <b>+ New list</b> adds one.</>,
      <>Pick whose list you’re looking at in the row of people at the top. It stays pinned while you scroll. Each person has their own background color, the same on every list, so you can tell at a glance whose list you’re on.</>,
      <>Each item has a status strip. Tap <b>Not packed</b>, <b>Set aside</b>, <b>Packed</b> or <b>In car</b> to set it in one tap. <b>⋯</b> has the rest: Not Bringing, Needs charging and Need to buy.</>,
      <>Tap the green <b>+</b> button to add items. Type a name and press Enter, and keep adding. Matching Gear Closet items show up as you type. Tap <b>Done</b> when finished.</>,
      <>Tap an item’s name to open its details: every status, quantity, who carries it, a link to your Gear Closet item, and <b>Shared group gear</b>.</>,
      <><b>Not packed</b> lists everything still left, grouped by person in their color. Each item has the same status strip, so you can set statuses right there. Items you change stay on screen (crossed out) until you leave, so a mis-tap is easy to undo. Tap an item to open its list.</>,
    ],
    tips: [
      <>The <b>Group Gear</b> list is for shared things like the tent and stove. Set who brings and who carries each one.</>,
      <>The list menu can set every item for everyone at once.</>,
    ],
  },
  {
    id: 'packed-in',
    emoji: '🧳',
    title: 'Where things are packed',
    intro: 'Say what each item is packed in: another item, like the bear canister or your backpack, or a place you name, like a car.',
    clip: 'packed-in',
    phone: true,
    clipAlt: 'Choosing what the stove is packed in, then opening the backpack to see what is inside it',
    steps: [
      <>Tap an item’s name to open its details, then tap <b>Packed in</b>.</>,
      <>Pick an item from any of the trip’s lists, or a place. To add a place, type its name (like <i>Sam’s car</i>) under <b>Places</b> and tap <b>Add</b>. Places you’ve used show up for every item on the trip.</>,
      <>You only pick one thing per item. The chain builds itself, so the stove in the cook kit in the bear canister in the backpack shows as <i>Cook kit › Bear canister › Backpack › Kiren’s car</i>.</>,
      <>On the list, each item shows a small <b>in …</b> tag. Containers also show how many things are inside.</>,
      <>Open a container to see everything <b>Inside</b> it, nested, from every list, with each item’s status. It makes a handy last check before you leave.</>,
    ],
    tips: [
      <>Your pick applies to everyone, and each person’s copy goes in their own container, so your stove goes in your cook kit. Tick <b>Only for</b> a person to choose something else just for them, like a different car.</>,
      <>An item someone else carries goes in the carrier’s container. Shared group gear goes in the container of whoever carries it.</>,
      <>Items that would make a loop, like the bear canister inside the stove, aren’t offered.</>,
    ],
  },
  {
    id: 'packing-side-by-side',
    emoji: '👥',
    title: 'Packing side by side',
    intro: 'On a wide screen, see everyone’s packing at once.',
    clip: 'packing-side-by-side',
    clipAlt: 'Switching a packing list to Side by side, with one column per person',
    steps: [
      <>On a computer or tablet (at least 900 pixels wide) with two or more packers, use the <b>List / Side by side</b> switch.</>,
      <>Each person gets a column, and you can tap statuses in any column.</>,
      <>Your choice is remembered on this device. Phones always show the list.</>,
    ],
  },
  {
    id: 'checklists',
    emoji: '✅',
    title: 'Checklists',
    intro: 'Checklists are reusable lists of steps, like “Leave the house” or “Car camping setup”. Make them once and link them to any trip.',
    clip: 'checklists',
    clipAlt: 'Creating a checklist with a phase, items and an assignee',
    steps: [
      <>Open <b>Checklists</b> in the top bar and tap <b>+ New checklist</b>.</>,
      <>Type each step in <b>Add an item</b> and press Enter. Drag the handle to reorder.</>,
      <>Tap <b>Add as phase</b> to add a heading like “Before driving”. Steps below it belong to that phase, so everyone finishes one phase before the next.</>,
      <>Tap <b>+ Who</b> on a step to say who does it: a name, a role like “Adult 1” that each trip fills in, or Everyone. With several people, choose whether <b>each person</b> does it or <b>any one</b> of them.</>,
      <>Tick steps here for a one-off run, and <b>Uncheck all</b> to start over.</>,
    ],
  },
  {
    id: 'trip-checklists',
    emoji: '☑️',
    title: 'Checklists on a trip',
    intro: 'Link checklists to a trip. Each trip keeps its own ticks, so the same checklist works for every trip.',
    clip: 'trip-checklists',
    clipAlt: 'Linking a checklist to a trip, picking a person and ticking their next step',
    steps: [
      <>On the trip’s <b>Checklists</b> tab, tap <b>+ Link a checklist</b> and pick one.</>,
      <>Pick a person at the top to see only their steps and their <b>next step</b>. <b>Everyone</b> shows the whole list.</>,
      <>Tap a step’s people to change who does it on this trip only. Roles are filled in once per trip.</>,
      <>On a wide screen, <b>Side by side</b> shows a column for each person.</>,
    ],
  },
  {
    id: 'gear-closet',
    emoji: '📦',
    title: 'Gear Closet',
    intro: 'The Gear Closet is your list of gear, with weights and notes, that packing lists can draw from.',
    clip: 'gear-closet',
    clipAlt: 'Adding a tent to the Gear Closet and searching for it',
    steps: [
      <>Open <b>Gear Closet</b> in the top bar and add an item with its name, category, weight and notes.</>,
      <>Search by name, notes or category. The totals at the top add up your weights.</>,
      <>When you add an item to a packing list, pick it from your Gear Closet so its weight and notes come along.</>,
    ],
  },
  {
    id: 'templates',
    emoji: '📋',
    title: 'Templates',
    intro: 'A template is a starting point for trips you do often, with its packing lists, days and checklists.',
    clip: 'templates',
    clipAlt: 'Opening Templates and starting a trip from one',
    steps: [
      <>On a trip, open <b>⋯</b> and choose <b>Save as Template</b>.</>,
      <>Open <b>Templates</b> in the top bar. <b>Use Template</b> makes a new trip from it.</>,
      <><b>Edit</b> opens the template in the trip editor. Tap <b>Done</b> when you’re finished.</>,
    ],
  },
  {
    id: 'sharing',
    emoji: '🤝',
    title: 'Sharing a trip',
    intro: 'Plan together. People you share with see and edit the trip, its packing and its checklists.',
    clip: 'sharing',
    clipAlt: 'Opening the Share dialog and adding someone by email',
    steps: [
      <>Tap <b>Share</b> on the trip page.</>,
      <>Under <b>Add by Email</b>, enter the email they sign in with. The trip shows up on their Trips page.</>,
      <>Or turn on <b>Anyone with the link can edit</b> and send the link. They can edit the plan without signing in. Anyone who has the link can do that, so turn it off when you’re done.</>,
      <>Remove someone from <b>Currently Shared With</b> to stop sharing with them.</>,
    ],
  },
  {
    id: 'debrief',
    emoji: '📓',
    title: 'Debrief and completed trips',
    intro: 'After the trip, keep notes and your Strava activities on the Debrief tab.',
    clip: 'debrief',
    clipAlt: 'Adding a discussion note and marking a trip completed',
    steps: [
      <>Tap <b>+ Add Discussion</b> to write notes. Each note shows who wrote it.</>,
      <>Tap <b>+ Add Strava</b> and paste an activity link or embed code. Adding one marks the trip completed.</>,
      <>Use the <b>Mark completed</b> button in the header to mark a trip done, or tap it again to undo.</>,
    ],
    tips: [<>Completed trips move to Past trips once their last day has gone by.</>],
  },
  {
    id: 'offline',
    emoji: '📴',
    title: 'Using it offline',
    intro: 'Before you head out of signal, set the app for offline. Trips, packing lists, gear and checklists then keep working with no connection.',
    clip: 'offline',
    phone: true,
    clipAlt: 'Ticking packing items in offline mode, with the Offline mode pill showing',
    steps: [
      <>While you still have a connection, tap <b>📴 Set for offline</b> in the top bar. It saves a copy of everything on this device.</>,
      <>Keep ticking and editing. An <b>Offline mode</b> pill at the bottom left counts your changes. They stay on this device, and changes made elsewhere don’t come in.</>,
      <>When you’re back online, or something changed online, the app asks whether to <b>Set to online</b>. Tap it to send your changes, or <b>Stay offline</b> to keep going.</>,
      <>If you and someone else (or Claude) changed the same thing, the app asks which version to keep. Everything else is combined.</>,
    ],
    tips: [
      <>Without offline mode, the app always shows what’s saved online, so Claude’s edits appear within a minute.</>,
      <>To throw away your offline edits instead, tap <b>Discard my offline changes</b> when it asks.</>,
      <>Deleting or leaving a trip, the weather and the Map tab need a connection.</>,
    ],
  },
  {
    id: 'settings',
    emoji: '⚙️',
    title: 'Settings and connecting Claude',
    intro: 'Settings has your account and a connector, so Claude and other apps can read and edit your trips, packing, checklists and gear.',
    clip: 'settings',
    clipAlt: 'Opening Settings and creating a connector key',
    steps: [
      <>Tap <b>⚙️ Settings</b> in the top bar.</>,
      <>Under <b>Connect Claude and other apps</b>, tick <b>Allow edits</b> if Claude should be able to change things, then tap <b>Create key</b>.</>,
      <>Copy the <b>Claude connector URL</b>. In Claude, go to Settings → Connectors → Add custom connector and paste it. The key is shown only once.</>,
      <>Tap <b>Turn off access</b> any time to cut it off.</>,
    ],
    tips: [<>Keep the URL private. Anyone who has it can read your gear and trips.</>],
  },
];

/**
 * A short looping recording that plays like a GIF, at a fraction of a GIF's
 * size. It loads only when scrolled into view and pauses when out of view.
 * With reduced motion it shows the first frame and play controls instead.
 */
function HelpClip({ name, label }: { name: string; label: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const reduceMotion = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  useEffect(() => {
    const video = ref.current;
    if (!video || reduceMotion || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) void video.play().catch(() => {});
      else video.pause();
    }, { threshold: 0.25 });
    observer.observe(video);
    return () => observer.disconnect();
  }, [reduceMotion]);

  const src = `${import.meta.env.BASE_URL}help/${name}`;
  return (
    <video
      ref={ref}
      src={`${src}.mp4`}
      poster={`${src}.jpg`}
      aria-label={label}
      muted
      loop
      playsInline
      preload="none"
      controls={reduceMotion}
    />
  );
}

export function HelpView() {
  return (
    <div className="gear-closet-container help-view">
      <div className="gear-closet-header">
        <div className="gear-closet-title-section">
          <h1>❓ Help</h1>
          <p className="help-lead">How to use each part of Adventure Planner.</p>
        </div>
      </div>

      <nav className="help-toc" aria-label="Help topics">
        {HELP_TOPICS.map(topic => (
          <a key={topic.id} href={`#help-${topic.id}`} onClick={event => {
            event.preventDefault();
            document.getElementById(`help-${topic.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}>
            <span aria-hidden="true">{topic.emoji}</span>{topic.title}
          </a>
        ))}
      </nav>

      {HELP_TOPICS.map(topic => (
        <section key={topic.id} id={`help-${topic.id}`} className="help-topic" aria-labelledby={`help-${topic.id}-title`}>
          <div className="help-topic-text">
            <h2 id={`help-${topic.id}-title`}><span aria-hidden="true">{topic.emoji}</span> {topic.title}</h2>
            <p className="help-intro">{topic.intro}</p>
            <ol className="help-steps">
              {topic.steps.map((step, index) => <li key={index}>{step}</li>)}
            </ol>
            {topic.tips && topic.tips.length > 0 && (
              <ul className="help-tips">
                {topic.tips.map((tip, index) => <li key={index}>{tip}</li>)}
              </ul>
            )}
          </div>
          {topic.clip && (
            <figure className={`help-clip ${topic.phone ? 'is-phone' : ''}`}>
              <HelpClip name={topic.clip} label={topic.clipAlt ?? topic.title} />
              {topic.clipNote && <figcaption>{topic.clipNote}</figcaption>}
            </figure>
          )}
        </section>
      ))}
    </div>
  );
}
