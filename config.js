/*
  Site settings. This is the only file besides events.json you should need to edit.
  See README.md for where each value comes from.
*/
window.TXIORG_CONFIG = {
  orgName: "Texas IORG",
  orgFullName: "Grand Assembly of Texas, International Order of the Rainbow for Girls",
  mainSite: "https://www.txiorg.org/",

  // Shown on every page and in confirmation emails.
  contactEmail: "txiorgtlt@kantex.net",

  // The Google Apps Script web app URL (ends in /exec).
  // Leave empty to run in demo mode: nothing is saved and payments are simulated.
  endpoint: "https://script.google.com/macros/s/AKfycbzMGlqXmenEZdjmaDyyL0lYA4tJf0ReqtXQ5p2_PFK57ZmzDDIiyMiClh9nsKSorfbqZQ/exec",

  // How online payments are taken: "zeffy" (free for the Grand Assembly) or "paypal".
  paymentProvider: "zeffy",

  // Zeffy: the link to the "Registration payment" form. Online payment stays hidden until this is set.
  zeffyUrl: "https://www.zeffy.com/en-US/ticketing/registration-payment-4",
  // Suggested Zeffy tip, as a percent of the total, shown with the payment steps.
  zeffyTipPercent: 5,

  // PayPal (only if paymentProvider is "paypal"): REST app Client ID. The secret goes in Apps Script.
  paypalClientId: "",
  currency: "USD",

  // Assembly dropdown on the registration form, grouped by area.
  // Taken from the Find An Assembly page on txiorg.org. "Other" is added automatically.
  assemblies: {
    "Dallas": ["Dallas #33", "Henderson Co. #369", "Kilgore #168", "North Texas #383", "Plano #320",
      "Richardson #291", "Roy Stanley #127", "Sunshine #375"],
    "Fort Worth": ["Alvarado #68", "Arlington #96", "Brazos River LT #385", "Burleson #374", "Fort Worth #15",
      "Heart of Texas #386", "Rose #382"],
    "Houston": ["Conroe #73", "Houston #8", "Melrose #167", "Mid County #159", "Pearland #337",
      "Trinity River #379", "West Side #233"],
    "San Antonio": ["Austin #5", "Liberty-Waco #18", "New Braunfels #277", "San Antonio #3", "Schertz #280"],
    "West Texas": ["Abilene #86", "Amarillo-Palo Duro", "El Paso #4", "Horizon #384"]
  },

  // Optional "cover the card fee" checkbox for online card payments (PayPal/Stripe/Square), e.g.
  // { percent: 3.49, fixed: 0.49, recipient: "Grand Assembly" }. Keep in step with FEE_PERCENT / FEE_FIXED in Apps Script.
  // Not used with Zeffy, which charges no fee.
  fee: null,

  // Title dropdowns. "girl" is used for girls (tickets marked "minor"), "adult" for everyone else
  // and for the person registering. "Other" (type your own) is added automatically. Edit freely.
  titles: {
    adult: {
      "Assembly": ["Mother Advisor", "Board Chairman", "Advisory Board Member", "Rainbow Dad",
        "Parent", "Guardian", "Majority Member", "Friend of Rainbow"],
      "Grand": ["Grand Deputy", "Grand Executive Committee", "Grand Committee Member",
        "Grand Finance Committee", "Grand Assembly Chairman", "State Rainbow Dad"],
      "Supreme": ["Supreme Deputy", "Supreme Inspector", "Past Supreme Inspector",
        "Supreme Officer", "Member of the House of Gold"]
    },
    girl: {
      "Grand": ["Grand Worthy Advisor", "Grand Floor Officer", "Grand Representative",
        "Jr. Member, Grand Executive Committee", "Grand Flag Bearer", "Miss Service to Texas"],
      "Assembly": ["Worthy Advisor", "Associate Worthy Advisor", "Charity", "Hope", "Faith",
        "Drill Leader", "Love", "Religion", "Nature", "Immortality", "Fidelity", "Patriotism", "Service",
        "Chaplain", "Recorder", "Treasurer", "Confidential Observer", "Outer Observer", "Musician",
        "Choir Director", "Member"]
    }
  },

  // Shown when someone chooses to pay by check.
  check: {
    payableTo: "Grand Assembly of Texas",
    mailTo: "[check mailing address removed]\n[removed]\n[removed]",
    note: "Write your confirmation number on the memo line."
  }
};
