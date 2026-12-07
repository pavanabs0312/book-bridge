INSERT INTO users (name, email, password_salt, password_hash, role, status, email_verified_at)
VALUES
  ('Aarav Sharma', 'aarav@bookbridge.local', 'e720c001d62ad0867caefbdf3b64ca16', '90f949420c54ab826c8fd365628b602c960831397d19fc3cfe3206940c11afdf8fbd968a821c201badcb63aec527eff81fb6de364eedaec9a4d83a51db5d8e00', 'student', 'active', NOW()),
  ('Diya Nair', 'diya@bookbridge.local', '76a378ce0ec1e229fada4603ab95fc88', '3098d62d2f7d65e79a2b29a22170f1e8381f28567d2a3fdefd1699bba7d18a7d6ab2843cc3dcd1716b77880b1d97aed4b1a5e8943eb6c15e614eedd8afcd6a04', 'student', 'active', NOW()),
  ('Rohan Verma', 'rohan@bookbridge.local', 'f31ded0a87c520d1f65c0b30c1e1eeb4', '9d2fd7217f930c1bfd623fa7ae74946a0696a9e8e2ae92861bbc3144c110e0292478288553ffcc4aa43dab72548a2f6378c10e2fa8d833b1d219b9920ae0de90', 'student', 'active', NOW()),
  ('BookBridge Admin', 'admin@bookbridge.local', '59afabe622327938f47c3adb1a5c70de', '7cb1ee20701eec3952ba0685b4a5b76e1d077b46bfdbc1a39208d4bcca3c23cd12ea235923d27d726d9b2098ff43b2d898ab6776e1e90f779f314734c78665f7', 'admin', 'active', NOW())
ON CONFLICT (email) DO NOTHING;

DO $$
DECLARE
  aarav_id INTEGER;
  diya_id INTEGER;
  rohan_id INTEGER;
  clrs_id INTEGER;
  clean_code_id INTEGER;
  hawking_id INTEGER;
  wings_id INTEGER;
  mano_id INTEGER;
  accepted_req_id INTEGER;
  completed_req_id INTEGER;
  pending_req_id INTEGER;
  convo_id INTEGER;
BEGIN
  SELECT id INTO aarav_id FROM users WHERE email = 'aarav@bookbridge.local';
  SELECT id INTO diya_id FROM users WHERE email = 'diya@bookbridge.local';
  SELECT id INTO rohan_id FROM users WHERE email = 'rohan@bookbridge.local';

  IF (SELECT COUNT(*) FROM books) = 0 THEN
    INSERT INTO books (title, author, isbn, category, listing_type, icon, tone, owner_id, description, availability)
    VALUES
      ('Python Programming', 'Reema Thareja', '9789352605217', 'Programming', 'Exchange', '🐍', 'green', aarav_id, 'Well-maintained B.Tech Python textbook with clear examples and chapter exercises.', 'Available'),
      ('Java: The Complete Reference', 'Herbert Schildt', '9781260440232', 'Programming', 'Available', '☕', 'peach', diya_id, '11th Edition, clean pages with no highlights. Available to borrow for the semester.', 'Available'),
      ('Introduction to Algorithms', 'Thomas H. Cormen', '9780262046305', 'Programming', 'Exchange', '💻', 'blue', rohan_id, 'CLRS classic algorithms reference. Happy to exchange for Systems or Networks books.', 'Unavailable'),
      ('A Brief History of Time', 'Stephen Hawking', '9780553380163', 'Science', 'Available', '🌌', 'lilac', aarav_id, 'Paperback in very good condition. Great introductory cosmology read.', 'Available'),
      ('Wings of Fire', 'A. P. J. Abdul Kalam', '9788173711466', 'Literature', 'Exchange', '🚀', 'yellow', diya_id, 'Autobiography of Dr. A. P. J. Abdul Kalam. Lightly read paperback.', 'Unavailable'),
      ('The Alchemist', 'Paulo Coelho', '9780062315007', 'Literature', 'Available', '✨', 'pink', rohan_id, 'Clean English paperback edition ready to lend to fellow students.', 'Available'),
      ('Engineering Mathematics', 'B. S. Grewal', '9788193328491', 'Education', 'Exchange', '📐', 'blue', aarav_id, 'Higher Engineering Mathematics for semester exams; includes solved question notes.', 'Available'),
      ('Database System Concepts', 'Abraham Silberschatz', '9780078022159', 'Programming', 'Available', '🗄️', 'green', diya_id, 'Core DBMS reference covering relational algebra, SQL, transactions, and indexing.', 'Available'),
      ('Clean Code', 'Robert C. Martin', '9780132350884', 'Programming', 'Available', '💻', 'green', aarav_id, 'Practical handbook of agile software craftsmanship. Great for software engineering labs.', 'Available'),
      ('Operating System Concepts', 'Abraham Silberschatz', '9781119800361', 'Programming', 'Exchange', '💻', 'blue', diya_id, '10th Edition dinosaur book. Looking to exchange for Computer Networks or Compiler Design.', 'Available'),
      ('Digital Logic and Computer Design', 'M. Morris Mano', '9789332542525', 'Engineering', 'Available', '⚙️', 'peach', rohan_id, 'Essential digital electronics & logic gates reference in neat condition.', 'Available'),
      ('Concepts of Physics', 'H. C. Verma', '9788177091878', 'Science', 'Exchange', '🔬', 'lilac', aarav_id, 'Volume 1 & 2 notes bundle, clean spine and pages.', 'Available'),
      ('How to Win Friends and Influence People', 'Dale Carnegie', '9780671027032', 'Education', 'Available', '🎓', 'yellow', diya_id, 'Communication and soft-skills classic for placement preparation.', 'Available'),
      ('Basic Electrical Engineering', 'D. C. Kulshreshtha', '9789353167288', 'Engineering', 'Available', '⚙️', 'pink', rohan_id, 'First-year engineering textbook with circuit diagrams intact.', 'Available');

    SELECT id INTO clrs_id FROM books WHERE title = 'Introduction to Algorithms' LIMIT 1;
    SELECT id INTO clean_code_id FROM books WHERE title = 'Clean Code' LIMIT 1;
    SELECT id INTO hawking_id FROM books WHERE title = 'A Brief History of Time' LIMIT 1;
    SELECT id INTO wings_id FROM books WHERE title = 'Wings of Fire' LIMIT 1;
    SELECT id INTO mano_id FROM books WHERE title = 'Digital Logic and Computer Design' LIMIT 1;

    INSERT INTO reviews (book_id, user_id, rating, content)
    VALUES
      (clrs_id, diya_id, 5, 'Clear explanations and essential for Data Structures & Algorithms exam prep.'),
      (clrs_id, aarav_id, 5, 'Heavy book, great condition! Really helped me master dynamic programming.'),
      (clean_code_id, rohan_id, 5, 'Must-read for writing maintainable project code before internships.'),
      (hawking_id, diya_id, 4, 'Accessible introduction to black holes and relativity without heavy math.'),
      (mano_id, diya_id, 5, 'Best reference for Boolean algebra, K-maps, and sequential circuits.')
    ON CONFLICT (book_id, user_id) DO NOTHING;

    INSERT INTO wishlists (user_id, book_id)
    VALUES
      (diya_id, clean_code_id),
      (aarav_id, mano_id)
    ON CONFLICT (user_id, book_id) DO NOTHING;

    INSERT INTO book_requests (requester_id, title, author, category, notes, status)
    VALUES
      (aarav_id, 'Computer Networking: A Top-Down Approach', 'James F. Kurose', 'Programming', 'Looking for 7th or 8th edition for Semester 5.', 'Open'),
      (diya_id, 'Design Patterns', 'Erich Gamma', 'Programming', 'Any clean paperback copy is fine.', 'Open');

    INSERT INTO requests (book_id, requester_id, status, book_title, owner_id_snapshot, owner_name_snapshot)
    VALUES (clrs_id, diya_id, 'Accepted', 'Introduction to Algorithms', rohan_id, 'Rohan Verma')
    RETURNING id INTO accepted_req_id;

    INSERT INTO conversations (exchange_request_id) VALUES (accepted_req_id) RETURNING id INTO convo_id;
    INSERT INTO messages (conversation_id, sender_id, content)
    VALUES
      (convo_id, rohan_id, 'Hi Diya! I accepted your request for Introduction to Algorithms. Can we meet near the main library desk tomorrow at 1 PM?'),
      (convo_id, diya_id, 'Yes, 1 PM at the main library desk works great. Thank you!');

    INSERT INTO notifications (user_id, type, message, book_id, exchange_request_id)
    VALUES (diya_id, 'request_accepted', 'Your request for "Introduction to Algorithms" was accepted.', clrs_id, accepted_req_id);

    INSERT INTO requests (book_id, requester_id, status, book_title, owner_id_snapshot, owner_name_snapshot)
    VALUES (wings_id, rohan_id, 'Completed', 'Wings of Fire', diya_id, 'Diya Nair')
    RETURNING id INTO completed_req_id;
    INSERT INTO conversations (exchange_request_id) VALUES (completed_req_id);

    INSERT INTO requests (book_id, requester_id, status, book_title, owner_id_snapshot, owner_name_snapshot)
    VALUES (mano_id, aarav_id, 'Pending', 'Digital Logic and Computer Design', rohan_id, 'Rohan Verma')
    RETURNING id INTO pending_req_id;
    INSERT INTO notifications (user_id, type, message, book_id, exchange_request_id)
    VALUES (rohan_id, 'exchange_request', 'Aarav Sharma requested "Digital Logic and Computer Design".', mano_id, pending_req_id);
  END IF;
END $$;
